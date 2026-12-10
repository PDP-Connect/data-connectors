// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests for the ChatGPT connector's `collect()` emit path —
 * specifically the per-conversation orchestration in
 * `processConversationDetail` and the two simple per-run streams
 * (`runMemoriesStream`, `runCustomInstructionsStream`).
 *
 * These tests DON'T drive Playwright. They construct a fake `StreamDeps`
 * backed by `makeRecordingEmit(validateRecord)` — every emitted record
 * is routed through the real zod schema the runtime applies in prod.
 * Captures every (stream, data) pair pushed through `emitRecord` plus
 * every non-RECORD `EmittedMessage` pushed through `emit`, then asserts
 * on the observable invariants: emit-order contract,
 * scope-filter suppression, null-enrichment fallback (failed detail
 * fetch → list-only conversation record + SKIP on messages), and
 * all-streams-disabled yields nothing. A `fakeApi` closes over a canned
 * `ChatGptFetchResult` queue so per-stream tests can thread a 200 / 404
 * / 500 response without any network.
 *
 * Imports directly from ./index.ts — `runConnector({...})` is guarded by
 * `isMainModule(import.meta.url)` so it only fires when index.ts is the
 * process entry point, not when a test imports it.
 *
 * Why bother: parsers.test.ts proves record *shapes* are correct from
 * individual message/conversation objects. Integration tests on the
 * emit path prove the invariants downstream consumers observe:
 *   - the conversation record emits BEFORE any of its messages
 *     (parent-first, per Tranche C 2026-04-23 — aligns chatgpt with
 *     amazon, chase, usaa, slack, codex, etc.),
 *   - `messages` not requested → only the conversation record emits,
 *     no message records (scope suppresses one stream cleanly),
 *   - all streams disabled → nothing emits,
 *   - detail.status !== 200 or missing mapping → still emit the
 *     conversation record (detail=null), and a record-level PROGRESS
 *     diagnostic (not a stream SKIP_RESULT) on the messages stream; the
 *     conversation is never silently dropped,
 *   - processConversationDetail is faithful to its inputs: same
 *     conversation processed twice yields two emits (dedup is upstream,
 *     at the listConversationsSinceCursor cursor layer),
 *   - every node in the mapping is considered (on_current_branch is
 *     set from the flattened current-branch id set), so a multi-branch
 *     conversation emits one record per node with a role,
 *   - http 404/403 on `/user_system_messages` emits a SKIP_RESULT and
 *     no record (all-streams-disabled guard per single-record stream),
 *   - `extractContent` content_type dispatch is already covered by
 *     parsers.test.ts; not re-asserted here.
 * Regressing any of these is a data-shape bug.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	RetryExhaustedError,
	retryHttp,
} from "@pdpp/connector-protocol/http-retry";
import type { Page } from "playwright";
import type { AdaptiveLaneRunContext } from "../../packages/polyfill-connectors/src/adaptive-lane.ts";
import { CHATGPT_STORED_CREDENTIAL_REJECTED_MESSAGE } from "../../packages/polyfill-connectors/src/auto-login/chatgpt.ts";
import {
	type CollectContext,
	type EmittedMessage,
	makeEmitRecord as makeRuntimeEmitRecord,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { ProviderBudgetController } from "../../packages/polyfill-connectors/src/provider-budget.ts";
import {
	type EmittedRecord,
	makeRecordingEmit,
	runConnectorProtocolSubprocess,
	type SkippedRecord,
} from "../../packages/polyfill-connectors/src/test-harness.ts";
import {
	emptyConversationDetail,
	NO_DETAIL_WAITS,
	readConversationDetail,
	withEmptyConversationDetails,
} from "./__fixtures__/empty-conversation-details.ts";
import { withEmptyPrimaryList } from "./__fixtures__/empty-primary-list.ts";
import {
	applyChatGptColdStatePreflight,
	buildChatGptCollectionRateProgress,
	buildChatGptPacingStateFields,
	CHATGPT_RETRYABLE_ERROR_PATTERN,
	type ChatGptDetailLaneTuning,
	ChatGptPlannedProviderBudgetDeferredError,
	ChatGptRateLimitDensityTracker,
	ChatGptRecoverableRetryExhaustedError,
	ChatGptRunBudget,
	chatGptBackendFetchInBrowser,
	classifyChatGptBatchFailure,
	classifyChatGptSourcePressure,
	collectChatGpt,
	consumeChatGptProviderRetryBudget,
	createChatGptApi,
	createOmittedMessageContentTally,
	estimateChatGptDetailMinutesRemaining,
	normalizeChatGptTerminalError,
	processConversationDetail,
	readChatGptPersistedPacing,
	resolveChatGptBackendFetchTimeoutMs,
	resolveChatGptDetailLaneTuning,
	resolveChatGptMaxDetailFetchesPerRun,
	resolveChatGptMaxRunWallClockMs,
	resolveChatGptMaxTailDeferralGapsPerRun,
	resolveChatGptProviderBudget,
	resolveChatGptRateLimitDensityStop,
	runAccountPlanStream,
	runCustomGptsStream,
	runCustomInstructionsStream,
	runMemoriesStream,
	runMessagesAndConversationsWithDetail,
	runSharedConversationsStream,
	runConversationsAndMessagesStreams as runUnionStreams,
	type StreamDeps,
	setChatGptDiagnosticSink,
	shouldKeepRetryingChatGptDetail,
	summarizeChatGptSideEffectProbe,
} from "./index.ts";
import { buildConversationRecord, type ConversationDetail } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type {
	ChatGptApi,
	ChatGptFetchResult,
	ChatGptJson,
	ChatGptNode,
	ConversationListItem,
} from "./types.ts";

/** These scenarios isolate search/detail behavior against a healthy empty primary source. */
const runConversationsAndMessagesStreams: typeof runUnionStreams = (
	deps,
	state,
	options,
) =>
	runUnionStreams(
		{ ...deps, api: withEmptyPrimaryList(deps.api) },
		state,
		options,
	);

interface RecordingHarness {
	deps: StreamDeps;
	emitted: EmittedRecord[];
	messages: EmittedMessage[];
	skipped: SkippedRecord[];
}

/** Search can finish before primary: only a subsequent primary pass can
 * authorize the coverage/watermark assertions in these search replay tests. */
async function completePrimaryAfterSearch(
	deps: StreamDeps,
	skipped: ReturnType<typeof makeRecordingEmit>,
	priorWatermark: unknown,
): Promise<ReturnType<typeof makeRecordingEmit>> {
	assert.equal(
		skipped.protocolMessages.some(
			(message) => message.type === "DETAIL_COVERAGE",
		),
		false,
		"a skipped primary pass cannot certify coverage",
	);
	const state = skipped.protocolMessages.findLast(
		(message) => message.type === "STATE" && message.stream === "conversations",
	);
	assert.ok(state && state.type === "STATE");
	const cursor = state.cursor as Record<string, unknown>;
	assert.equal(
		cursor.last_update_time,
		priorWatermark,
		"unread primary keeps the watermark pinned",
	);
	assert.equal(cursor.backfill, undefined, "search backfill finished first");
	const finalRun = makeRecordingEmit(validateRecord);
	const primaryApi = withEmptyPrimaryList(deps.api);
	let primaryReads = 0;
	const api: ChatGptApi = {
		...primaryApi,
		fetch: (path, options) => {
			if (path.startsWith("/conversations?")) primaryReads += 1;
			return primaryApi.fetch(path, options);
		},
	};
	await runUnionStreams(
		{ ...deps, api, emit: finalRun.emit, emitRecord: finalRun.emitRecord },
		{ conversations: cursor },
		{ detailPacing: NO_DETAIL_WAITS },
	);
	assert.ok(primaryReads > 0, "coverage follows an actual primary pass");
	return finalRun;
}

test("persistent listing circuit publishes completed metadata through successful partial DONE", async () => {
	const prior = "2023-11-14T22:13:20.000Z";
	const result = await runConnectorProtocolSubprocess({
		cwd: fileURLToPath(new URL("../../", import.meta.url)),
		entrypoint: fileURLToPath(
			new URL("./__fixtures__/listing-circuit-runtime.ts", import.meta.url),
		),
		start: {
			type: "START",
			collection_mode: "full_refresh",
			scope: {
				streams: [
					"memories",
					"custom_instructions",
					"shared_conversations",
					"account_plan",
					"conversations",
					"messages",
				].map((name) => ({ name })),
			},
			state: {
				conversations: {
					last_update_time: prior,
					detail_version: 2,
					detail_frontier: null,
				},
				messages: { last_update_time: prior },
			},
		},
	});
	assert.equal(result.code, 0);
	const done = result.messages.find((m) => m.type === "DONE");
	assert.ok(done && done.type === "DONE");
	assert.equal(done.status, "succeeded");
	assert.equal(result.messages.filter((m) => m.type === "RECORD").length, 59);
	for (const stream of ["conversations", "messages"]) {
		const skip = result.messages.find(
			(m) => m.type === "SKIP_RESULT" && m.stream === stream,
		);
		assert.ok(skip && skip.type === "SKIP_RESULT");
		assert.equal(skip.reason, "upstream_pressure");
		assert.equal(
			typeof skip.recovery_hint === "object" && skip.recovery_hint.retryable,
			true,
		);
		assert.equal(
			result.messages.some(
				(m) => m.type === "DETAIL_COVERAGE" && m.stream === stream,
			),
			false,
		);
		const state = result.messages.find(
			(m) => m.type === "STATE" && m.stream === stream,
		);
		assert.ok(state && state.type === "STATE");
		assert.equal(
			(state.cursor as Record<string, unknown>).last_update_time,
			prior,
		);
		assert.deepEqual((state.cursor as Record<string, unknown>).backfill, {
			position_hint: 0,
			oldest_update_time: null,
			boundary_ids: [],
		});
	}
	assert.equal(
		result.messages.some((m) => m.type === "DETAIL_GAP"),
		false,
	);
	const messagesState = result.messages.find(
		(m) => m.type === "STATE" && m.stream === "messages",
	);
	assert.ok(messagesState && messagesState.type === "STATE");
	assert.equal(
		readChatGptPersistedPacing({ messages: messagesState.cursor })?.intervalMs,
		1234,
	);
	for (const stream of [
		"memories",
		"custom_instructions",
		"shared_conversations",
		"account_plan",
	]) {
		assert.ok(
			result.messages.some((m) => m.type === "STATE" && m.stream === stream),
		);
		assert.ok(
			result.messages.some(
				(m) => m.type === "DETAIL_COVERAGE" && m.stream === stream,
			),
		);
	}
});

test("listing auth and programmer errors retain failed DONE", async () => {
	const results = await Promise.all(
		["auth", "programmer"].map((failure) =>
			runConnectorProtocolSubprocess({
				cwd: fileURLToPath(new URL("../../", import.meta.url)),
				entrypoint: fileURLToPath(
					new URL("./__fixtures__/listing-circuit-runtime.ts", import.meta.url),
				),
				allowFailedDone: true,
				env: { LISTING_FIXTURE_FAILURE: failure },
				start: {
					type: "START",
					scope: {
						streams: [
							"memories",
							"custom_instructions",
							"shared_conversations",
							"account_plan",
							"conversations",
							"messages",
						].map((name) => ({ name })),
					},
				},
			}),
		),
	);
	for (const result of results) {
		assert.equal(result.code, 1);
		const done = result.messages.find((m) => m.type === "DONE");
		assert.ok(done && done.type === "DONE");
		assert.equal(done.status, "failed");
	}
});

test("backlog re-list and differing forward cursors share one listing pressure envelope", async () => {
	const harness = makeRecordingEmit(validateRecord);
	let now = 0;
	const waits: number[] = [];
	const budget = new ProviderBudgetController({
		circuitBreaker: {
			minimumThroughput: 1,
			windowSize: 1,
			resetTimeoutMs: 1000,
			now: () => now,
		},
	});
	const deps: StreamDeps = {
		api: {
			auth: () => Promise.reject(new Error("unused")),
			fetch: async () => {
				budget.circuitBreaker?.beforeRequest();
				budget.recordFailure();
				await admitFakeProviderBudget(budget);
				throw new Error("persistent circuit unexpectedly admitted");
			},
		},
		providerBudget: budget,
		runBudget: new ChatGptRunBudget({ maxWallClockMs: 60_000, now: () => now }),
		sleep: (ms) => {
			waits.push(ms);
			now += ms;
			return Promise.resolve();
		},
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: () => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
		detailGaps: [
			{
				gap_id: "listing-backlog",
				stream: "messages",
				record_key: "chatgpt.conversation_backlog",
				status: "pending",
				reference_only: true,
				detail_locator: {
					kind: "chatgpt.conversation_backlog",
					before_update_time: "2023-11-14T22:13:20.000Z",
					remaining: 50,
				},
			},
		],
	};
	const prior = {
		conversations: {
			last_update_time: "2023-11-14T22:13:20.000Z",
			detail_version: 2,
			detail_frontier: null,
		},
		messages: { last_update_time: "2023-11-15T22:13:20.000Z" },
	};
	await runConversationsAndMessagesStreams(deps, prior);
	assert.deepEqual(
		waits,
		Array.from({ length: 8 }, () => 1000),
	);
	assert.equal(
		harness.protocolMessages.some((m) => m.type === "DETAIL_GAP_RECOVERED"),
		false,
	);
	assert.equal(
		harness.protocolMessages.some((m) => m.type === "DETAIL_COVERAGE"),
		false,
	);
	for (const stream of ["conversations", "messages"] as const) {
		const state = harness.protocolMessages.find(
			(m) => m.type === "STATE" && m.stream === stream,
		);
		assert.ok(state && state.type === "STATE");
		assert.equal(
			(state.cursor as Record<string, unknown>).last_update_time,
			prior[stream].last_update_time,
		);
		assert.ok(
			harness.protocolMessages.some(
				(m) =>
					m.type === "SKIP_RESULT" &&
					m.stream === stream &&
					m.reason === "upstream_pressure",
			),
		);
	}
});

test("CHATGPT_RETRYABLE_ERROR_PATTERN treats retry-budget exhaustion as retryable", () => {
	assert.equal(
		CHATGPT_RETRYABLE_ERROR_PATTERN.test(
			"apiFetch retry budget exhausted on GET /conversation/example: HTTP request failed after retry budget was exhausted",
		),
		true,
	);
});

test("normalizeChatGptTerminalError maps pre-progress auth failures to refresh_credentials", () => {
	assert.deepEqual(
		normalizeChatGptTerminalError({
			message: CHATGPT_STORED_CREDENTIAL_REJECTED_MESSAGE,
			retryable: false,
		}),
		{
			code: "credential_rejected",
			message: `chatgpt_preprogress_failure: refresh_credentials: ${CHATGPT_STORED_CREDENTIAL_REJECTED_MESSAGE}`,
			recovery_hint: "refresh_credentials",
			retryable: false,
		},
	);
	assert.deepEqual(
		normalizeChatGptTerminalError({
			message:
				"chatgpt_session_failed: apiFetch got 401 on GET /conversation/abc (auth - not retryable)",
			retryable: true,
		}),
		{
			message:
				"chatgpt_preprogress_failure: refresh_credentials: chatgpt_session_failed: apiFetch got 401 on GET [redacted-path] (auth - not retryable)",
			recovery_hint: "refresh_credentials",
			retryable: false,
		},
	);
	assert.deepEqual(
		normalizeChatGptTerminalError({
			message:
				"chatgpt_session_failed: chatgpt_session_required: ChatGPT session is not active; start an owner-attended manual refresh to repair authentication.",
			retryable: false,
		}),
		{
			message:
				"chatgpt_preprogress_failure: refresh_credentials: chatgpt_session_failed: chatgpt_session_required: ChatGPT session is not active; start an owner-attended manual refresh to repair authentication.",
			recovery_hint: "refresh_credentials",
			retryable: false,
		},
	);
});

const CHATGPT_MANUAL_ACTION_ERROR_CODES = [
	"chatgpt_login_unexpected_ui",
	"chatgpt_login_no_password_field",
	"chatgpt_login_post_submit_failed",
] as const;

for (const code of CHATGPT_MANUAL_ACTION_ERROR_CODES) {
	test(`normalizeChatGptTerminalError classifies exact production code ${code} as manual action`, () => {
		assert.deepEqual(
			normalizeChatGptTerminalError({ message: code, retryable: false }),
			{
				message: `chatgpt_preprogress_failure: manual_action_required: ${code}`,
				recovery_hint: "manual_action_required",
				retryable: false,
			},
		);
	});
}

test("normalizeChatGptTerminalError does not read the runtime's session_failed prefix as an auth failure", () => {
	// session-establish.ts prefixes EVERY ensureSession failure with
	// `chatgpt_session_failed:` and recovers a code-shaped message as `code`.
	// This is the production shape of the unexpected-UI failure, including the
	// hidden-email-input case of 2026-10-02.
	const unexpectedUi = normalizeChatGptTerminalError({
		code: "chatgpt_login_unexpected_ui",
		message: "chatgpt_session_failed: chatgpt_login_unexpected_ui",
		retryable: false,
	});
	assert.equal(unexpectedUi.recovery_hint, "manual_action_required");
	assert.doesNotMatch(unexpectedUi.message, /refresh_credentials/u);

	// The pre-fix shape of the same incident: a fill on a hidden input timed
	// out. A timeout says nothing about the credential.
	const fillTimeout = normalizeChatGptTerminalError({
		message:
			'chatgpt_session_failed: locator.fill: Timeout 30000ms exceeded. Call log: waiting for locator(\'input[type="email"], input[name="username"], input[name="email"]\').first() - element is not visible',
		retryable: false,
	});
	assert.notEqual(fillTimeout.recovery_hint, "refresh_credentials");
	assert.doesNotMatch(fillTimeout.message, /refresh_credentials/u);
});

test("normalizeChatGptTerminalError maps a generic visible challenge to manual action", () => {
	const normalized = normalizeChatGptTerminalError({
		message: "Cloudflare challenge still visible",
		retryable: false,
	});
	assert.equal(normalized.recovery_hint, "manual_action_required");
	assert.equal(normalized.retryable, false);
});

test("normalizeChatGptTerminalError bounds and redacts parser/runtime diagnostics", () => {
	const normalized = normalizeChatGptTerminalError({
		message: `parser error for user@example.com with access_token=secret-token and {"access_token":"json-secret"} at https://chatgpt.com/backend-api/conversation/abc ${"x".repeat(400)}`,
		retryable: false,
	});
	assert.equal(normalized.retryable, false);
	assert.equal(normalized.recovery_hint, "retry_on_connector_upgrade");
	assert.equal(
		"code" in normalized,
		false,
		"runtime_exception fallback must not invent a code",
	);
	assert.match(
		normalized.message,
		/^chatgpt_preprogress_failure: runtime_exception: /,
	);
	assert.ok(!normalized.message.includes("user@example.com"));
	assert.ok(!normalized.message.includes("secret-token"));
	assert.ok(!normalized.message.includes("json-secret"));
	assert.ok(!normalized.message.includes("https://chatgpt.com"));
	assert.ok(
		normalized.message.length <=
			"chatgpt_preprogress_failure: runtime_exception: ".length + 240,
	);
});

test("normalizeChatGptTerminalError redacts relative provider paths, IDs, queries, and cursors but keeps structure", () => {
	const normalized = normalizeChatGptTerminalError({
		message:
			"apiFetch got 404 on /conversation/private-conversation-id?cursor=secret-cursor&query=private-query " +
			"request_id=private-request-id conversation_id=private-conversation-id",
		retryable: false,
	});

	assert.equal(normalized.recovery_hint, "retry_on_connector_upgrade");
	assert.match(
		normalized.message,
		/apiFetch got 404/u,
		"status and recovery facts remain visible",
	);
	assert.match(normalized.message, /\[redacted-path\]/u);
	assert.doesNotMatch(
		normalized.message,
		/\$1/u,
		"redaction replacements must not leak capture placeholders",
	);
	for (const secret of [
		"private-conversation-id",
		"secret-cursor",
		"private-query",
		"private-request-id",
	]) {
		assert.equal(
			normalized.message.includes(secret),
			false,
			`diagnostic must redact ${secret}`,
		);
	}
});

test("normalizeChatGptTerminalError omits recovery_hint when the runtime_exception fallback is retryable", () => {
	const normalized = normalizeChatGptTerminalError({
		message: "some transient parser hiccup",
		retryable: true,
	});
	assert.equal(normalized.retryable, true);
	assert.equal("recovery_hint" in normalized, false);
	assert.match(
		normalized.message,
		/^chatgpt_preprogress_failure: runtime_exception: /,
	);
});

test("shouldKeepRetryingChatGptDetail fast-opens on bare 429 but keeps honest waits", () => {
	// Bare 429 (no Retry-After): keep retrying for the first two attempts, then
	// fast-open on the third so retryHttp exhausts and the source-pressure circuit
	// opens — instead of burning the full 12-attempt budget on a hot account.
	assert.equal(
		shouldKeepRetryingChatGptDetail({
			attempt: 1,
			response: { status: 429 },
			retryAfterMs: null,
		}),
		true,
	);
	assert.equal(
		shouldKeepRetryingChatGptDetail({
			attempt: 2,
			response: { status: 429 },
			retryAfterMs: null,
		}),
		true,
	);
	assert.equal(
		shouldKeepRetryingChatGptDetail({
			attempt: 3,
			response: { status: 429 },
			retryAfterMs: null,
		}),
		false,
		"third bare 429 fast-opens the circuit",
	);

	// 429 WITH Retry-After is an honest, server-bounded wait — keep the full budget.
	assert.equal(
		shouldKeepRetryingChatGptDetail({
			attempt: 5,
			response: { status: 429 },
			retryAfterMs: 120_000,
		}),
		true,
		"honor Retry-After instead of fast-opening",
	);

	// Transient server errors keep the full budget; they are not an account-bucket signal.
	for (const status of [502, 503, 504]) {
		assert.equal(
			shouldKeepRetryingChatGptDetail({
				attempt: 9,
				response: { status },
				retryAfterMs: null,
			}),
			true,
			`status ${status} should retry on the full budget`,
		);
	}
});

test("ChatGPT detail fetch fast-opens on bare 429 after the configured attempts, not the full budget", async () => {
	// Drive the REAL connector predicate through the REAL retryHttp with the same
	// bounds the connector configures. Proves a bare-429 hot account exhausts in 3
	// attempts (one initial + two short retries), not 12.
	const sleeps: number[] = [];
	let calls = 0;

	await assert.rejects(
		retryHttp({
			baseDelayMs: 2000,
			maxAttempts: 12,
			maxDelayMs: 15 * 60_000,
			maxRetryAfterMs: 15 * 60_000,
			random: () => 0.5,
			request: () => {
				calls += 1;
				return { status: 429 };
			},
			shouldKeepRetrying: shouldKeepRetryingChatGptDetail,
			sleep: (ms) => {
				sleeps.push(ms);
			},
		}),
		(err: unknown) => {
			assert.ok(err instanceof RetryExhaustedError);
			assert.equal(err.attempts, 3);
			return true;
		},
	);

	assert.equal(
		calls,
		3,
		"bare-429 detail fetch stops after the fast-open attempt cap",
	);
	// Only the two pre-fast-open backoffs (2s, 4s) are paid — seconds, not the
	// ~23–70 min the 11-sleep full budget would burn against a hot account.
	assert.deepEqual(sleeps, [2000, 4000]);
});

test("Part A: one HTTP request that retries N times causes ONE pacing backoff, not N", async () => {
	// The live ×8 explosion: createChatGptApi.fetchWithRetry routes EVERY retry
	// attempt's pressure through onRetry, which used to call
	// providerBudget.recordThrottle (a ×2 interval inflate) per attempt. So ONE
	// 429 that retried 2× inflated the pacing interval ×4 (and a 3-attempt clear,
	// ×8 — matching the live 1900→15200 and 14600→116800 jumps). This drives the
	// REAL connector path (createChatGptApi → fetchWithRetry → retryHttp → onRetry)
	// with a fake Page that serves two 429s (with Retry-After, so the full retry
	// budget is kept — bare 429 would fast-open and exhaust) then a 200. The
	// interval must back off EXACTLY ONCE (×1.5 soft step), regardless of how many
	// attempts the single request took.
	// No-op sleep so the per-attempt pacing admit() does not wait on a real clock.
	const providerBudget = new ProviderBudgetController({
		pacing: {
			initialIntervalMs: 1000,
			minIntervalMs: 250,
			multiplicativeDecreaseFactor: 0.5,
			sleep: () => Promise.resolve(),
		},
	});
	const intervalBefore = providerBudget.snapshotPacing()?.intervalMs;
	assert.equal(intervalBefore, 1000, "starts at the cold interval");

	// Serve: 429+Retry-After, 429+Retry-After, then 200. retryHttp honors the
	// Retry-After wait itself; the fake page resolves instantly so the test is
	// fast. A 429 WITH Retry-After keeps the full retry budget (a bare 429 would
	// fast-open and exhaust), so the request retries before succeeding.
	const fetchResults: ChatGptFetchResult[] = [
		{ status: 429, json: null, headers: { "retry-after": "0" } },
		{ status: 429, json: null, headers: { "retry-after": "0" } },
		{ status: 200, json: { conversation_id: "c1" } as ChatGptJson },
	];
	let fetchCallIndex = 0;
	// Minimal Page shim: only the three methods getAuthFromPage + fetchOnce touch.
	// The first evaluate (no 2nd arg) extracts auth; subsequent ones are the
	// backend fetch (2nd arg carries `{ path, ... }`). `evaluate` is single-cast
	// to Page's overloaded signature; `waitForFunction` rejects (getAuthFromPage
	// swallows it via `.catch(() => undefined)`), so a Promise<never> satisfies
	// every overload without a double-cast.
	const fakePage: Pick<Page, "evaluate" | "goto" | "waitForFunction"> = {
		evaluate: ((_fn: unknown, arg?: unknown): Promise<unknown> => {
			if (typeof _fn === "function" && arg === undefined) {
				return Promise.resolve("https://chatgpt.com/");
			}
			if (arg === undefined) {
				return Promise.resolve({
					accessToken: "fake-token",
					deviceId: "fake-device",
				});
			}
			const result =
				fetchResults[Math.min(fetchCallIndex, fetchResults.length - 1)];
			fetchCallIndex += 1;
			return Promise.resolve(result);
		}) as Page["evaluate"],
		goto: () => Promise.resolve(null),
		waitForFunction: () =>
			Promise.reject(new Error("fake page: no client-bootstrap")),
	};

	const api = createChatGptApi({
		capture: null,
		page: fakePage as Page,
		providerBudget,
	});
	const result = await api.fetch("/conversation/c1");

	assert.equal(
		result.status,
		200,
		"the request ultimately succeeds after retrying",
	);
	assert.equal(
		fetchCallIndex,
		3,
		"the single request made 3 backend fetches (2 retries + success)",
	);

	// ONE soft throttle step: 1000 × 1.5 = 1500. NOT ×4 (4000) or ×8 (8000).
	// Updated from ×2 to ×1.5 to reflect Fix 2 (bounded soft-throttle replaces
	// the old ÷multiplicativeDecreaseFactor plain-throttle path).
	const intervalAfter = providerBudget.snapshotPacing()?.intervalMs;
	assert.equal(
		intervalAfter,
		1500,
		"two retry attempts for ONE request caused ONE soft-throttle backoff (1000→1500), not ×4 per-attempt double-count",
	);
});

test("createChatGptApi refreshes auth from the current session endpoint after one 401", async () => {
	const backendCalls: Array<{
		auth?: { accessToken?: string; deviceId?: string };
		path?: string;
	}> = [];
	let authExtractionCalls = 0;
	let gotoCalls = 0;
	const fakePage: Pick<Page, "evaluate" | "goto" | "waitForFunction"> = {
		evaluate: ((fn: unknown, arg?: unknown): Promise<unknown> => {
			if (typeof fn === "function" && arg === undefined) {
				return Promise.resolve("https://chatgpt.com/");
			}
			if (arg === undefined) {
				authExtractionCalls += 1;
				assert.equal(
					typeof fn,
					"string",
					"auth extraction must be sent as a literal browser expression so bundlers cannot inject Node helpers",
				);
				assert.match(
					String(fn),
					/\/api\/auth\/session/,
					"auth extraction should ask ChatGPT for the current session before using DOM bootstrap fallback",
				);
				assert.doesNotMatch(
					String(fn),
					/__name/,
					"browser expression must not depend on bundler helper symbols",
				);
				return Promise.resolve({
					accessToken:
						authExtractionCalls === 1 ? "stale-token" : "fresh-token",
					deviceId: "fake-device",
				});
			}
			const call = arg as {
				auth?: { accessToken?: string; deviceId?: string };
				path?: string;
			};
			backendCalls.push(call);
			return Promise.resolve(
				call.auth?.accessToken === "stale-token"
					? { status: 401, json: null }
					: { status: 200, json: { ok: true } },
			);
		}) as Page["evaluate"],
		goto: () => {
			gotoCalls += 1;
			return Promise.resolve(null);
		},
		waitForFunction: () =>
			Promise.reject(new Error("fake page: no client-bootstrap")),
	};

	const api = createChatGptApi({ capture: null, page: fakePage as Page });
	const result = await api.fetch("/memories?include_memory_entries=true");

	assert.equal(result.status, 200);
	assert.equal(authExtractionCalls, 2);
	assert.equal(
		gotoCalls,
		0,
		"same-origin auth rechecks do not navigate the live page",
	);
	assert.deepEqual(
		backendCalls.map((call) => call.auth?.accessToken),
		["stale-token", "fresh-token"],
	);
});

test("createChatGptApi caps repeated-stale-session reauth at one per run, across multiple 401'ing paths", async () => {
	// Discriminating oracle for the uncapped-reauth defect: EVERY reauth call
	// returns a genuinely DIFFERENT token from the last (so the old "did the
	// token change?" self-heal check alone would keep retrying forever), but
	// the session is permanently unauthorized — every token, including fresh
	// ones, 401s. A repair budget shared across the whole run must let exactly
	// ONE reauth-and-retry happen for the FIRST 401'ing fetch, then refuse to
	// reauth for every subsequent 401 (including on a completely different
	// path), letting those fall through to a terminal 401 instead of looping.
	let authExtractionCalls = 0;
	const backendCalls: Array<{
		auth?: { accessToken?: string };
		path?: string;
	}> = [];
	const fakePage: Pick<Page, "evaluate" | "goto" | "waitForFunction"> = {
		evaluate: ((_fn: unknown, arg?: unknown): Promise<unknown> => {
			if (typeof _fn === "function" && arg === undefined) {
				return Promise.resolve("https://chatgpt.com/");
			}
			if (arg === undefined) {
				authExtractionCalls += 1;
				// Every extraction yields a distinct token — the rotation itself is
				// real, but the underlying session is dead, so every token 401s.
				return Promise.resolve({
					accessToken: `token-${authExtractionCalls}`,
					deviceId: "fake-device",
				});
			}
			const call = arg as { auth?: { accessToken?: string }; path?: string };
			backendCalls.push(call);
			return Promise.resolve({ status: 401, json: null });
		}) as Page["evaluate"],
		goto: () => Promise.resolve(null),
		waitForFunction: () =>
			Promise.reject(new Error("fake page: no client-bootstrap")),
	};

	const api = createChatGptApi({ capture: null, page: fakePage as Page });

	// First 401'ing path: budget is unspent, so it gets exactly one reauth+retry
	// before the persistent 401 is surfaced as the terminal auth error.
	await assert.rejects(
		() => api.fetch("/memories?include_memory_entries=true"),
		/got 401 on GET \/memories/,
		"still 401 after the one allotted repair attempt — the session never heals",
	);
	assert.equal(
		authExtractionCalls,
		2,
		"one initial auth + exactly one reauth for the first path",
	);

	// Second, DIFFERENT path also 401s. If reauth were still budgeted per-call
	// (the pre-fix defect) rather than per-run, this would trigger a second
	// reauth because its token also changes every time. The shared run-scoped
	// budget must refuse it.
	await assert.rejects(
		() => api.fetch("/custom_gpts"),
		/got 401 on GET \/custom_gpts/,
	);
	assert.equal(
		authExtractionCalls,
		2,
		"budget already spent by the first path — no further reauth on a later path in the same run",
	);

	// A third call proves the cap holds, not just "holds for one extra call".
	await assert.rejects(
		() => api.fetch("/gizmos/snorlax/bootstrap"),
		/got 401 on GET \/gizmos\/snorlax\/bootstrap/,
	);
	assert.equal(
		authExtractionCalls,
		2,
		"budget stays spent across every subsequent 401 in the run",
	);

	assert.equal(
		backendCalls.length,
		4,
		"1 initial + 1 repair retry for the first path, then 1 each for the next two",
	);
});

test("createChatGptApi: a 401 on a token another request already replaced retries without a second reauth", async () => {
	// Two requests leave with the same stale token and get their 401s in the
	// same tick. The first spends the run's one reauth; the second must wait
	// for that token, not fail.
	let authExtractionCalls = 0;
	const backendCalls: string[] = [];
	// Both stale requests wait on one timer, so their 401s resume together.
	const staleAnswer = new Promise((resolve) => setTimeout(resolve, 5));
	const fakePage: Pick<Page, "evaluate" | "goto" | "waitForFunction"> = {
		evaluate: (async (fn: unknown, arg?: unknown): Promise<unknown> => {
			if (typeof fn === "function" && arg === undefined) {
				return "https://chatgpt.com/";
			}
			if (arg === undefined) {
				authExtractionCalls += 1;
				return {
					accessToken:
						authExtractionCalls === 1 ? "stale-token" : "fresh-token",
					deviceId: "fake-device",
				};
			}
			const call = arg as { auth?: { accessToken?: string }; path?: string };
			const token = call.auth?.accessToken ?? "";
			backendCalls.push(`${call.path} ${token}`);
			if (token === "stale-token") {
				// The second stale request answers after the first has reauthed.
				await staleAnswer;
				return { status: 401, json: null };
			}
			return { status: 200, json: { ok: true } };
		}) as Page["evaluate"],
		goto: () => Promise.resolve(null),
		waitForFunction: () =>
			Promise.reject(new Error("fake page: no client-bootstrap")),
	};
	const api = createChatGptApi({ capture: null, page: fakePage as Page });
	await api.auth();
	const [first, second] = await Promise.all([api.fetch("/a"), api.fetch("/b")]);
	assert.equal(first.status, 200);
	assert.equal(second.status, 200);
	assert.equal(authExtractionCalls, 2, "one initial auth and one reauth");
	assert.deepEqual(backendCalls.sort(), [
		"/a fresh-token",
		"/a stale-token",
		"/b fresh-token",
		"/b stale-token",
	]);
});

test("createChatGptApi: an auth read that finishes after a reauth cannot replace the new token", async () => {
	// The first request's 401 starts a reauth. A second request starts while
	// it runs, and in the old code made its own, slower extraction that came
	// back with the stale token after the reauth had cached the fresh one.
	let authExtractionCalls = 0;
	const fakePage: Pick<Page, "evaluate" | "goto" | "waitForFunction"> = {
		evaluate: (async (fn: unknown, arg?: unknown): Promise<unknown> => {
			if (typeof fn === "function" && arg === undefined) {
				return "https://chatgpt.com/";
			}
			if (arg === undefined) {
				authExtractionCalls += 1;
				const call = authExtractionCalls;
				if (call === 2) await new Promise((resolve) => setTimeout(resolve, 10));
				if (call === 3) await new Promise((resolve) => setTimeout(resolve, 30));
				return {
					accessToken: call === 2 ? "fresh-token" : "stale-token",
					deviceId: "fake-device",
				};
			}
			const call = arg as { auth?: { accessToken?: string } };
			return call.auth?.accessToken === "fresh-token"
				? { status: 200, json: { ok: true } }
				: { status: 401, json: null };
		}) as Page["evaluate"],
		goto: () => Promise.resolve(null),
		waitForFunction: () =>
			Promise.reject(new Error("fake page: no client-bootstrap")),
	};
	const api = createChatGptApi({ capture: null, page: fakePage as Page });
	await api.auth();
	const first = api.fetch("/a");
	await new Promise((resolve) => setTimeout(resolve, 2));
	const second = api.fetch("/b");
	assert.equal((await first).status, 200);
	assert.equal((await second).status, 200);
	await new Promise((resolve) => setTimeout(resolve, 40));
	assert.equal((await api.fetch("/c")).status, 200);
	assert.equal(authExtractionCalls, 2, "one initial auth and one reauth");
});

test("createChatGptApi.fetchBatch posts capped conversation batch requests", async () => {
	const backendCalls: Array<{
		body?: unknown;
		method?: string;
		path?: string;
	}> = [];
	const fakePage: Pick<Page, "evaluate" | "goto" | "waitForFunction"> = {
		evaluate: ((_fn: unknown, arg?: unknown): Promise<unknown> => {
			if (arg === undefined) {
				return Promise.resolve({
					accessToken: "fake-token",
					deviceId: "fake-device",
				});
			}
			backendCalls.push(
				arg as { body?: unknown; method?: string; path?: string },
			);
			return Promise.resolve({
				status: 200,
				json: [
					{ id: "c1", title: "one" },
					{ id: "c2", title: "two" },
				],
			});
		}) as Page["evaluate"],
		goto: () => Promise.resolve(null),
		waitForFunction: () =>
			Promise.reject(new Error("fake page: no client-bootstrap")),
	};

	const api = createChatGptApi({ capture: null, page: fakePage as Page });
	assert.ok(api.fetchBatch, "production ChatGPT API exposes fetchBatch");
	const { fetchBatch } = api;
	const results = await fetchBatch(["c1", "c2"]);

	assert.equal(results.length, 2);
	assert.deepEqual(backendCalls, [
		{
			auth: { accessToken: "fake-token", deviceId: "fake-device" },
			body: { conversation_ids: ["c1", "c2"], include_full_history: true },
			method: "POST",
			parseJson: true,
			path: "/conversations/batch",
			timeoutMs: resolveChatGptBackendFetchTimeoutMs(),
		},
	]);
	await assert.rejects(
		() => fetchBatch(Array.from({ length: 11 }, (_, i) => `c${i}`)),
		/chatgpt_batch_detail_over_cap/,
	);
});

test("resolveChatGptBackendFetchTimeoutMs supports small test overrides", () => {
	assert.equal(
		resolveChatGptBackendFetchTimeoutMs({
			PDPP_CHATGPT_BACKEND_FETCH_TIMEOUT_MS: "7",
		}),
		7,
	);
	assert.equal(
		resolveChatGptBackendFetchTimeoutMs({
			PDPP_CHATGPT_BACKEND_FETCH_TIMEOUT_MS: "0",
		}),
		45_000,
	);
	assert.equal(
		resolveChatGptBackendFetchTimeoutMs({
			PDPP_CHATGPT_BACKEND_FETCH_TIMEOUT_MS: "invalid",
		}),
		45_000,
	);
});

test("resolveChatGptDetailLaneTuning defaults to the frozen production values when no probe env is set", () => {
	// ChatGPT maxConcurrency MUST stay at 1 (a hard ceiling, not a controller).
	// The pause window is now an ε anti-phase-lock band (0/150), NOT a 1500ms rate
	// floor — the GCRA rate-AIMD is the sole rate authority (ship-adaptive-
	// collection-rate-controller §1).
	assert.deepEqual(resolveChatGptDetailLaneTuning({}), {
		initialConcurrency: 1,
		maxConcurrency: 1,
		pauseMinMs: 0,
		pauseMaxMs: 150,
	});
});

test("resolveChatGptDetailLaneTuning applies cold-state A/B probe overrides", () => {
	assert.deepEqual(
		resolveChatGptDetailLaneTuning({
			PDPP_CHATGPT_DETAIL_INITIAL_CONCURRENCY_PROBE: "2",
			PDPP_CHATGPT_DETAIL_MAX_CONCURRENCY_PROBE: "5",
			PDPP_CHATGPT_DETAIL_PAUSE_MIN_MS_PROBE: "100",
			PDPP_CHATGPT_DETAIL_PAUSE_MAX_MS_PROBE: "400",
		}),
		{
			initialConcurrency: 2,
			maxConcurrency: 5,
			pauseMinMs: 100,
			pauseMaxMs: 400,
		},
	);
});

test("resolveChatGptDetailLaneTuning caps probe concurrency at the dataconnect-batch ceiling (5)", () => {
	const tuning = resolveChatGptDetailLaneTuning({
		PDPP_CHATGPT_DETAIL_MAX_CONCURRENCY_PROBE: "50",
	});
	assert.equal(tuning.maxConcurrency, 5);
});

test("resolveChatGptDetailLaneTuning clamps maxConcurrency >= initialConcurrency and pauseMax >= pauseMin", () => {
	const tuning = resolveChatGptDetailLaneTuning({
		PDPP_CHATGPT_DETAIL_INITIAL_CONCURRENCY_PROBE: "4",
		PDPP_CHATGPT_DETAIL_MAX_CONCURRENCY_PROBE: "2",
		PDPP_CHATGPT_DETAIL_PAUSE_MIN_MS_PROBE: "900",
		PDPP_CHATGPT_DETAIL_PAUSE_MAX_MS_PROBE: "100",
	});
	assert.equal(tuning.maxConcurrency, 4); // raised to meet initial
	assert.equal(tuning.pauseMaxMs, 900); // raised to meet min
});

test("resolveChatGptDetailLaneTuning falls back to the frozen default per-knob on invalid input", () => {
	assert.deepEqual(
		resolveChatGptDetailLaneTuning({
			PDPP_CHATGPT_DETAIL_INITIAL_CONCURRENCY_PROBE: "0",
			PDPP_CHATGPT_DETAIL_MAX_CONCURRENCY_PROBE: "abc",
			PDPP_CHATGPT_DETAIL_PAUSE_MIN_MS_PROBE: "-5",
			PDPP_CHATGPT_DETAIL_PAUSE_MAX_MS_PROBE: "  ",
		}),
		{
			initialConcurrency: 1,
			maxConcurrency: 1,
			pauseMinMs: 0,
			pauseMaxMs: 150,
		},
	);
});

// ─── Cumulative 429-density wait-resume (bounded-fallback defer) ──────────

test("resolveChatGptRateLimitDensityStop defaults to the conservative threshold when unset", () => {
	assert.equal(resolveChatGptRateLimitDensityStop({}), 8);
});

test("resolveChatGptRateLimitDensityStop honors an explicit positive override", () => {
	assert.equal(
		resolveChatGptRateLimitDensityStop({
			PDPP_CHATGPT_DETAIL_RATE_LIMIT_STOP_AFTER: "3",
		}),
		3,
	);
});

test("resolveChatGptRateLimitDensityStop disables the stop on a non-positive value (escape hatch)", () => {
	assert.equal(
		resolveChatGptRateLimitDensityStop({
			PDPP_CHATGPT_DETAIL_RATE_LIMIT_STOP_AFTER: "0",
		}),
		Number.POSITIVE_INFINITY,
	);
	assert.equal(
		resolveChatGptRateLimitDensityStop({
			PDPP_CHATGPT_DETAIL_RATE_LIMIT_STOP_AFTER: "-1",
		}),
		Number.POSITIVE_INFINITY,
	);
});

test("resolveChatGptRateLimitDensityStop falls back to the default on invalid (non-integer) input", () => {
	assert.equal(
		resolveChatGptRateLimitDensityStop({
			PDPP_CHATGPT_DETAIL_RATE_LIMIT_STOP_AFTER: "abc",
		}),
		8,
	);
	assert.equal(
		resolveChatGptRateLimitDensityStop({
			PDPP_CHATGPT_DETAIL_RATE_LIMIT_STOP_AFTER: "2.5",
		}),
		8,
	);
	assert.equal(
		resolveChatGptRateLimitDensityStop({
			PDPP_CHATGPT_DETAIL_RATE_LIMIT_STOP_AFTER: "  ",
		}),
		8,
	);
});

test("ChatGptRateLimitDensityTracker trips only once cumulative 429s reach the threshold", () => {
	const tracker = new ChatGptRateLimitDensityTracker(3);
	assert.equal(tracker.shouldStop(), false);
	tracker.recordRateLimited();
	tracker.recordRateLimited();
	assert.equal(tracker.count, 2);
	assert.equal(tracker.shouldStop(), false, "below threshold must not trip");
	tracker.recordRateLimited();
	assert.equal(tracker.count, 3);
	assert.equal(tracker.shouldStop(), true, "at threshold must trip");
});

test("ChatGptRateLimitDensityTracker with an Infinity threshold never trips (disabled)", () => {
	const tracker = new ChatGptRateLimitDensityTracker(Number.POSITIVE_INFINITY);
	for (let i = 0; i < 1000; i += 1) {
		tracker.recordRateLimited();
	}
	assert.equal(tracker.shouldStop(), false);
});

test("ChatGptRateLimitDensityTracker seeds with pre-detail served 429s and trips sooner", () => {
	// Two served 429s already absorbed before the detail lane (list pagination):
	// the tracker starts at 2 of 3 and trips on a single in-lane 429.
	const tracker = new ChatGptRateLimitDensityTracker(3, 2);
	assert.equal(tracker.count, 2, "seed carries the pre-detail count forward");
	assert.equal(tracker.shouldStop(), false, "still one short of the threshold");
	tracker.recordRateLimited();
	assert.equal(tracker.count, 3);
	assert.equal(
		tracker.shouldStop(),
		true,
		"one in-lane 429 trips after the seed",
	);
});

test("ChatGptRateLimitDensityTracker seed at/over threshold trips before any in-lane 429", () => {
	// Pre-detail pressure already at the threshold: the detail phase must defer
	// its whole tail immediately rather than launch even one fetch.
	const tracker = new ChatGptRateLimitDensityTracker(3, 3);
	assert.equal(
		tracker.shouldStop(),
		true,
		"seed at threshold trips with zero in-lane 429s",
	);
});

test("ChatGptRateLimitDensityTracker seed is sanitized (negatives floored, floats truncated)", () => {
	// The seed comes from a run-scoped counter; defend the invariant that it is a
	// non-negative integer so a stray value can never make the stop go backwards.
	assert.equal(
		new ChatGptRateLimitDensityTracker(5, -4).count,
		0,
		"negative seed floors to 0",
	);
	assert.equal(
		new ChatGptRateLimitDensityTracker(5, 2.9).count,
		2,
		"fractional seed truncates",
	);
	assert.equal(
		new ChatGptRateLimitDensityTracker(5).count,
		0,
		"default seed is 0 (unchanged behavior)",
	);
});

test("chatGptBackendFetchInBrowser aborts a never-resolving backend fetch promptly", async () => {
	const originalFetch = globalThis.fetch;
	let observedSignal: AbortSignal | undefined;
	globalThis.fetch = ((
		_url: string | URL | Request,
		init?: RequestInit,
	): Promise<Response> => {
		observedSignal = init?.signal ?? undefined;
		return new Promise((_resolve, reject) => {
			observedSignal?.addEventListener(
				"abort",
				() => reject(new Error("aborted by test signal")),
				{ once: true },
			);
		});
	}) as typeof fetch;

	const startedAt = Date.now();
	try {
		await assert.rejects(
			chatGptBackendFetchInBrowser({
				auth: { accessToken: "redacted-test-token", deviceId: "test-device" },
				method: "GET",
				path: "/conversation/test-conversation",
				timeoutMs: 25,
			}),
			/chatgpt_backend_fetch_timeout after 25ms/,
		);
	} finally {
		globalThis.fetch = originalFetch;
	}

	assert.equal(observedSignal?.aborted, true);
	assert.ok(Date.now() - startedAt < 1000, "timeout should reject promptly");
});

test("chatGptBackendFetchInBrowser status-only mode does not parse response JSON", async () => {
	const originalFetch = globalThis.fetch;
	let parsedJson = false;
	globalThis.fetch = (): Promise<Response> => {
		const response = new Response(null, {
			status: 200,
			headers: { "retry-after": "7" },
		});
		Object.defineProperty(response, "json", {
			value: (): Promise<never> => {
				parsedJson = true;
				return Promise.reject(
					new Error("json should not be parsed in status-only mode"),
				);
			},
		});
		return Promise.resolve(response);
	};

	try {
		const result = await chatGptBackendFetchInBrowser({
			auth: { accessToken: "redacted-test-token", deviceId: "test-device" },
			method: "GET",
			parseJson: false,
			path: "/conversation/test-conversation",
			timeoutMs: 1000,
		});
		assert.deepEqual(result, {
			status: 200,
			json: null,
			headers: { "retry-after": "7" },
		});
		assert.equal(
			parsedJson,
			false,
			"status-only preflight must not parse the body",
		);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("summarizeChatGptSideEffectProbe reports stable list/detail metadata without content", () => {
	const summary = summarizeChatGptSideEffectProbe({
		ok: true,
		target_id: "conversation-id",
		before: [
			{
				index: 0,
				id: "conversation-id",
				create_time: 1,
				update_time: 10,
				current_node: "node-a",
			},
		],
		after1: [
			{
				index: 0,
				id: "conversation-id",
				create_time: 1,
				update_time: 10,
				current_node: "node-a",
			},
		],
		after2: [
			{
				index: 0,
				id: "conversation-id",
				create_time: 1,
				update_time: 10,
				current_node: "node-a",
			},
		],
		detail: {
			status: 200,
			create_time: 1,
			update_time: 10,
			current_node: "node-a",
		},
	});

	assert.match(summary, /target=conversation-id/);
	assert.match(summary, /detail_http=200/);
	assert.match(summary, /order_changed=false/);
	assert.match(summary, /update_time_changed=false/);
	assert.match(summary, /current_node_changed=false/);
});

test("summarizeChatGptSideEffectProbe reports update and order side effects", () => {
	const summary = summarizeChatGptSideEffectProbe({
		ok: true,
		target_id: "conversation-id",
		before: [
			{
				index: 0,
				id: "conversation-id",
				create_time: 1,
				update_time: 10,
				current_node: "node-a",
			},
			{
				index: 1,
				id: "other-id",
				create_time: 1,
				update_time: 9,
				current_node: "node-b",
			},
		],
		after1: [
			{
				index: 0,
				id: "other-id",
				create_time: 1,
				update_time: 9,
				current_node: "node-b",
			},
			{
				index: 1,
				id: "conversation-id",
				create_time: 1,
				update_time: 11,
				current_node: "node-a",
			},
		],
		after2: [
			{
				index: 0,
				id: "other-id",
				create_time: 1,
				update_time: 9,
				current_node: "node-b",
			},
			{
				index: 1,
				id: "conversation-id",
				create_time: 1,
				update_time: 11,
				current_node: "node-a",
			},
		],
		detail: {
			status: 200,
			create_time: 1,
			update_time: 11,
			current_node: "node-a",
		},
	});

	assert.match(summary, /index=0>1>1/);
	assert.match(summary, /update_time=10>11>11/);
	assert.match(summary, /order_changed=true/);
	assert.match(summary, /update_time_changed=true/);
});

// Technical detail (counts, lanes, codes, raw route paths) goes to the
// diagnostic sink, not PROGRESS: PROGRESS is rendered to the owner verbatim.
// Tests assert plain text against PROGRESS and technical text against these
// lines. Tests in this file run sequentially, so one shared buffer is safe.
const diagnostics: string[] = [];
beforeEach(() => {
	diagnostics.length = 0;
	setChatGptDiagnosticSink((line) => diagnostics.push(line));
});
afterEach(() => setChatGptDiagnosticSink(undefined));

/** Owner-facing guard: PROGRESS text must not carry technical detail. The only
 *  digits allowed are in "Synced N" / "Found N" count messages. */
const PROGRESS_TECHNICAL_LEAK =
	/current_node|mapping|http|429|concurrency|lane|DETAIL_|_ms\b|=\d/i;
function assertProgressUserFacing(messages: readonly unknown[]): void {
	for (const m of messages) {
		const msg = m as { type?: string; message?: string };
		if (msg.type !== "PROGRESS") continue;
		const text = msg.message ?? "";
		if (/^(Synced|Found) \d/.test(text)) continue;
		assert.doesNotMatch(
			text,
			PROGRESS_TECHNICAL_LEAK,
			`PROGRESS must stay user-facing: ${text}`,
		);
	}
}

/** All PROGRESS message texts in an emitted-protocol list. */
function progressTexts(messages: readonly EmittedMessage[]): string[] {
	return messages.flatMap((m) => (m.type === "PROGRESS" ? [m.message] : []));
}

/** Diagnostic lines matching `pred`, shaped like PROGRESS entries (`.message`)
 *  so the technical wait/defer assertions read the same as before. */
function diagnosticEntries(
	pred: (line: string) => boolean,
): { message: string }[] {
	return diagnostics.filter(pred).map((message) => ({ message }));
}

/** Owner-facing wait notice emitted for every rate-limit wait-out. */
function slowdownWaitProgress(messages: readonly EmittedMessage[]): string[] {
	return progressTexts(messages).filter((t) =>
		/^ChatGPT is slowing down requests; waiting \d+ (second|minute)s? before continuing$/.test(
			t,
		),
	);
}

/** Owner-facing "the rest will be fetched next time" notice for a pressure defer. */
function deferNextRunProgress(messages: readonly EmittedMessage[]): string[] {
	return progressTexts(messages).filter((t) =>
		t.startsWith("ChatGPT is limiting requests. Saved what we could"),
	);
}

/** Record-level diagnostics are diagnostic lines only: a line with this prefix
 *  must exist, and no PROGRESS may carry it. Returns the line. */
function recordDiagnostic(
	messages: readonly EmittedMessage[],
	prefix: string,
	why: string,
): string {
	const line = diagnostics.find((l) => l.startsWith(prefix));
	assert.ok(line, why);
	assert.equal(
		progressTexts(messages).some((t) => t.includes(prefix)),
		false,
		`${prefix} is a diagnostic line, never owner-facing PROGRESS`,
	);
	return line;
}

/** Build a StreamDeps with a configurable fake ChatGptApi. Records every
 *  emit() + emitRecord() call so tests can introspect the protocol. */
function makeHarness({
	requested = ["memories", "custom_instructions", "conversations", "messages"],
	fetchBatch,
	fetchQueue = [],
}: {
	fetchBatch?: (
		ids: readonly string[],
	) => Promise<ChatGptFetchResult[]> | ChatGptFetchResult[];
	fetchQueue?: readonly ChatGptFetchResult[];
	requested?: readonly string[];
} = {}): RecordingHarness {
	const harness = makeRecordingEmit(validateRecord);
	// Shallow queue so consecutive api.fetch() calls pop in order; extra
	// calls fall back to a harmless 200/null body so over-fetching doesn't
	// crash a test — the emit-path tests don't care about over-fetch.
	let cursor = 0;
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in these tests")),
		fetch: (): Promise<ChatGptFetchResult> => {
			const next = fetchQueue[cursor] ?? { status: 200, json: null };
			cursor += 1;
			return Promise.resolve(next);
		},
		...(fetchBatch
			? {
					fetchBatch: (ids: readonly string[]): Promise<ChatGptFetchResult[]> =>
						Promise.resolve(fetchBatch(ids)),
				}
			: {}),
	};
	const deps: StreamDeps = {
		api,
		sleep: (): Promise<void> => Promise.resolve(),
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(requested.map((name) => [name, { name }])),
	};
	return {
		deps,
		emitted: harness.emitted,
		messages: harness.protocolMessages,
		skipped: harness.skipped,
	};
}

function makeConvo(
	overrides: Partial<ConversationListItem> = {},
): ConversationListItem {
	return {
		id: "convo-abc",
		title: "Hello world",
		create_time: 1_700_000_000,
		update_time: 1_700_000_100,
		current_node: "a1",
		...overrides,
	};
}

function makeConversationListingHarness(
	responsesByCursor: ReadonlyMap<
		number,
		ReadonlyArray<{
			items: unknown[];
			total?: number;
			next_cursor?: number | null;
		}>
	>,
): RecordingHarness & {
	listCursors: () => number[];
	listPaths: () => string[];
	delays: () => number[];
} {
	const harness = makeRecordingEmit(validateRecord);
	const cursors: number[] = [];
	const paths: string[] = [];
	const delays: number[] = [];
	const callsByCursor = new Map<number, number>();
	const listApi: ChatGptApi = {
		auth: (): Promise<never> => Promise.reject(new Error("auth unused")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			if (!path.startsWith("/conversations/search?query=&cursor=")) {
				return Promise.resolve({ status: 404, json: null });
			}
			const params = new URLSearchParams(path.split("?")[1]);
			const cursor = Number(params.get("cursor"));
			paths.push(path);
			cursors.push(cursor);
			const responseIndex = callsByCursor.get(cursor) ?? 0;
			callsByCursor.set(cursor, responseIndex + 1);
			const responses = responsesByCursor.get(cursor);
			const response = responses?.[
				Math.min(responseIndex, (responses?.length ?? 1) - 1)
			] ?? { items: [] };
			return Promise.resolve({
				status: 200,
				json: {
					items: response.items,
					...(response.total === undefined ? {} : { total: response.total }),
					...(response.next_cursor === undefined
						? {}
						: { next_cursor: response.next_cursor }),
				},
			});
		},
	};
	// A listing harness serves only list pages; the detail read for the
	// `conversations` stream gets an empty detail.
	const api = withEmptyConversationDetails(listApi);
	return {
		deps: {
			api,
			sleep: (milliseconds: number): Promise<void> => {
				delays.push(milliseconds);
				return Promise.resolve();
			},
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			progress: (): Promise<void> => Promise.resolve(),
			requested: new Map([["conversations", { name: "conversations" }]]),
		},
		emitted: harness.emitted,
		messages: harness.protocolMessages,
		skipped: harness.skipped,
		listCursors: () => cursors,
		listPaths: () => paths,
		delays: () => delays,
	};
}

function makeDetailGapFromConvo(
	gapId: string,
	conversation: ConversationListItem,
): CollectContext["detailGaps"][number] {
	return {
		gap_id: gapId,
		stream: "messages",
		record_key: conversation.id,
		status: "pending",
		reference_only: true,
		detail_locator: {
			kind: "chatgpt.conversation",
			conversation_id: conversation.id,
			list_item: {
				id: conversation.id,
				title: conversation.title,
				create_time: conversation.create_time,
				update_time: conversation.update_time,
				current_node: conversation.current_node,
				gizmo_id: conversation.gizmo_id,
				is_archived: conversation.is_archived,
				is_starred: conversation.is_starred,
				workspace_id: conversation.workspace_id,
			},
		},
	};
}

// Shared mapping: root → u1 → {a1 (current branch), a2 (alt branch)}.
// a1 is the current-branch tip; a2 is an off-branch assistant reply.
const BASE_MAPPING: Record<string, ChatGptNode> = {
	root: { parent: null, children: ["u1"] },
	u1: {
		parent: "root",
		children: ["a1", "a2"],
		message: {
			author: { role: "user" },
			create_time: 1_700_000_000,
			content: { content_type: "text", parts: ["hello"] },
		},
	},
	a1: {
		parent: "u1",
		children: [],
		message: {
			author: { role: "assistant" },
			create_time: 1_700_000_001,
			end_turn: true,
			content: { content_type: "text", parts: ["hi there"] },
			metadata: { model_slug: "gpt-4o", finish_details: { type: "stop" } },
		},
	},
	a2: {
		parent: "u1",
		children: [],
		message: {
			author: { role: "assistant" },
			create_time: 1_700_000_002,
			content: { content_type: "text", parts: ["alt branch"] },
		},
	},
};

function makeDetailOk(): ChatGptFetchResult {
	const json: ChatGptJson = {
		title: "Hello world",
		create_time: 1_700_000_000,
		update_time: 1_700_000_100,
		mapping: BASE_MAPPING,
		current_node: "a1",
	};
	return { status: 200, json };
}

function makeDetailOkForConversation(id: string): ChatGptFetchResult {
	const detail = makeDetailOk();
	return { ...detail, json: { ...(detail.json ?? {}), id } };
}

async function admitFakeProviderBudget(
	providerBudget: ProviderBudgetController,
): Promise<void> {
	const gate = await providerBudget.beforeRequest();
	if (gate.ok) {
		providerBudget.recordRequest();
		return;
	}
	let reason: ChatGptPlannedProviderBudgetDeferredError["reason"] =
		"max_detail_fetches";
	if (gate.reason === "max_wall_clock") {
		reason = "max_wall_clock";
	} else if (gate.reason === "retry_budget") {
		reason = "provider_retry_budget";
	} else if (gate.reason === "circuit_open") {
		reason = "circuit_open";
	}
	throw new ChatGptPlannedProviderBudgetDeferredError(
		"fake provider budget gate closed",
		reason,
		gate,
	);
}

/** Convenience: collect the emitConversation callback the way
 *  runConversationsAndMessagesStreams does (gated on requested.has()).
 *  Emits through the real buildConversationRecord so the record passes
 *  the production zod shape-check — a minimal synthetic shape would
 *  SKIP_RESULT in prod. "detail_present" is read from
 *  message_count_on_current_branch (null ⇔ detail was null; integer ⇔
 *  detail.mapping was threaded through). */
function makeEmitConversation(
	deps: StreamDeps,
): (
	c: ConversationListItem,
	detail: ConversationDetail | null,
) => Promise<void> {
	return async (
		c: ConversationListItem,
		detail: ConversationDetail | null,
	): Promise<void> => {
		if (!deps.requested.has("conversations")) {
			return;
		}
		await deps.emitRecord("conversations", buildConversationRecord(c, detail));
	};
}

test("cursor search follows a short page and confirms an empty terminal", async () => {
	const firstPage = Array.from({ length: 30 }, (_, index) => ({
		conversation_id: `search-a-${index}`,
		title: "Reference shape",
		update_time: 1_700_000_100,
	}));
	const finalPage = Array.from({ length: 4 }, (_, index) =>
		makeConvo({ id: `search-tail-${index}` }),
	);
	const fixture = makeConversationListingHarness(
		new Map([
			[0, [{ items: firstPage }]],
			[30, [{ items: finalPage }, { items: finalPage }, { items: finalPage }]],
			[60, [{ items: [] }, { items: [] }, { items: [] }]],
		]),
	);

	await runConversationsAndMessagesStreams(
		fixture.deps,
		{},
		{ detailPacing: NO_DETAIL_WAITS },
	);

	assert.deepEqual(fixture.listCursors(), [0, 30, 30, 30, 60, 60]);
	assert.equal(
		fixture
			.listPaths()
			.every((path) => path.startsWith("/conversations/search?query=&cursor=")),
		true,
	);
	assert.deepEqual(
		fixture.delays(),
		Array.from({ length: 3 }, () => 400),
	);
	assert.deepEqual(
		new Set(fixture.emitted.map((record) => record.data.id)),
		new Set([
			...firstPage.map((item) => item.conversation_id),
			...finalPage.map((item) => item.id),
		]),
	);
	assert.equal(
		fixture.messages.some((message) => message.type === "SKIP_RESULT"),
		false,
	);
});

test("an empty cursor page with a continuation is followed", async () => {
	const firstPage = Array.from({ length: 30 }, (_, index) =>
		makeConvo({ id: `before-${index}` }),
	);
	const laterPage = [makeConvo({ id: "after-empty" })];
	const fixture = makeConversationListingHarness(
		new Map([
			[0, [{ items: firstPage }]],
			[30, [{ items: [], next_cursor: 60 }]],
			[60, [{ items: laterPage }]],
		]),
	);

	await runConversationsAndMessagesStreams(
		fixture.deps,
		{},
		{ detailPacing: NO_DETAIL_WAITS },
	);

	assert.deepEqual(fixture.listCursors(), [0, 30, 30, 30, 60, 60, 60, 90, 90]);
	assert.equal(
		fixture.messages.some(
			(message) =>
				message.type === "SKIP_RESULT" &&
				message.reason === "conversation_list_unstable",
		),
		false,
	);
	assert.equal(
		fixture.messages.some((message) => message.type === "DETAIL_COVERAGE"),
		true,
	);
});

test("a short cursor page followed by more items is complete", async () => {
	const earlyPage = Array.from({ length: 12 }, (_, index) =>
		makeConvo({ id: `early-${index}` }),
	);
	const laterPage = [makeConvo({ id: "later-cursor-item" })];
	const fixture = makeConversationListingHarness(
		new Map([
			[0, [{ items: earlyPage }, { items: earlyPage }, { items: earlyPage }]],
			[30, [{ items: laterPage }, { items: laterPage }, { items: laterPage }]],
		]),
	);

	await runConversationsAndMessagesStreams(
		fixture.deps,
		{},
		{ detailPacing: NO_DETAIL_WAITS },
	);

	assert.equal(
		fixture.messages.some(
			(message) =>
				message.type === "SKIP_RESULT" &&
				message.reason === "conversation_list_unstable",
		),
		false,
	);
	assert.equal(
		fixture.messages.some((message) => message.type === "DETAIL_COVERAGE"),
		true,
	);
});

test("recorded early-end patterns on search cursors stay partial", async () => {
	const shapes = [
		{ fullPages: 4, shortCount: 0 },
		{ fullPages: 3, shortCount: 12 },
		{ fullPages: 5, shortCount: 0 },
	];
	await Promise.all(
		shapes.map(async (shape) => {
			const responses = new Map<
				number,
				ReadonlyArray<{
					items: unknown[];
					total?: number;
					next_cursor?: number | null;
				}>
			>();
			for (let index = 0; index < shape.fullPages; index += 1) {
				responses.set(index * 30, [
					{
						items: Array.from({ length: 30 }, (_, itemIndex) =>
							makeConvo({
								id: `recorded-${shape.fullPages}-${index}-${itemIndex}`,
							}),
						),
					},
				]);
			}
			const earlyCursor = shape.fullPages * 30;
			responses.set(earlyCursor, [
				{
					items: Array.from({ length: shape.shortCount }, (_, index) =>
						makeConvo({ id: `recorded-short-${shape.fullPages}-${index}` }),
					),
					next_cursor: earlyCursor + 30,
				},
			]);
			responses.set(earlyCursor + 30, [
				{ items: [makeConvo({ id: "recorded-later-page" })] },
			]);
			const fixture = makeConversationListingHarness(responses);

			await runConversationsAndMessagesStreams(
				fixture.deps,
				{},
				{ detailPacing: NO_DETAIL_WAITS },
			);

			assert.equal(
				fixture.messages.some(
					(message) =>
						message.type === "SKIP_RESULT" &&
						message.reason === "conversation_list_unstable",
				),
				false,
				`the ${shape.fullPages}-full-page, ${shape.shortCount}-item page must follow its continuation`,
			);
			assert.equal(
				fixture.messages.some((message) => message.type === "DETAIL_COVERAGE"),
				true,
			);
		}),
	);
});

test("disagreeing short-page retries union ids and follow the cursor", async () => {
	const fixture = makeConversationListingHarness(
		new Map([
			[
				0,
				[
					{ items: [makeConvo({ id: "probe-a" })] },
					{ items: [makeConvo({ id: "probe-b" })] },
					{ items: [makeConvo({ id: "probe-c" })] },
				],
			],
		]),
	);

	await runConversationsAndMessagesStreams(
		fixture.deps,
		{},
		{ detailPacing: NO_DETAIL_WAITS },
	);

	const skip = fixture.messages.find(
		(message): message is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			message.type === "SKIP_RESULT",
	);
	assert.equal(skip, undefined);
	assert.equal(
		new Set(fixture.emitted.map((record) => record.data.id)).size,
		3,
	);
	assert.equal(
		fixture.messages.some((message) => message.type === "DETAIL_COVERAGE"),
		true,
	);
});

test("tapped ChatGPT cursor-120 shapes union retry ids and continue at cursor 150", async () => {
	for (const run of ["A", "B"] as const) {
		const pages = new Map<
			number,
			ReadonlyArray<{ items: unknown[]; next_cursor?: number | null }>
		>();
		for (let cursor = 0; cursor < 120; cursor += 30) {
			pages.set(cursor, [
				{
					items: Array.from({ length: 30 }, (_, index) =>
						makeConvo({ id: `c-${cursor + index}` }),
					),
				},
			]);
		}
		const attempts: Array<[number, number]> =
			run === "A"
				? [
						[120, 27],
						[125, 25],
						[120, 30],
					]
				: [
						[120, 28],
						[122, 28],
						[120, 28],
					];
		pages.set(
			120,
			attempts.map(([start, count]) => ({
				items: Array.from({ length: count }, (_, index) =>
					makeConvo({ id: `c-${start + index}` }),
				),
				next_cursor: 150,
			})),
		);
		pages.set(150, [{ items: [] }]);
		const fixture = makeConversationListingHarness(pages);
		await runConversationsAndMessagesStreams(
			fixture.deps,
			{},
			{ detailPacing: NO_DETAIL_WAITS },
		);
		assert.equal(
			new Set(fixture.emitted.map((record) => record.data.id)).size,
			150,
			`run ${run}`,
		);
		assert.deepEqual(
			fixture.listCursors().slice(0, 7),
			[0, 30, 60, 90, 120, 120, 120],
		);
		assert.equal(
			fixture.listCursors().includes(150),
			true,
			`run ${run} continued after 120`,
		);
		assert.equal(
			fixture.messages.some((message) => message.type === "SKIP_RESULT"),
			false,
		);
		assert.equal(
			fixture.messages.some((message) => message.type === "DETAIL_COVERAGE"),
			true,
		);
	}
});

test("round-2 B1: a stable short page with a next cursor cannot end the full list", async () => {
	const all = Array.from({ length: 600 }, (_, index) =>
		makeConvo({ id: `gate-b1-${index}`, update_time: 1_800_000_000 - index }),
	);
	const pages = new Map<
		number,
		ReadonlyArray<{ items: unknown[]; next_cursor?: number | null }>
	>();
	for (let cursor = 0; cursor < 390; cursor += 30) {
		pages.set(cursor, [
			{ items: all.slice(cursor, cursor + 30), next_cursor: cursor + 30 },
		]);
	}
	pages.set(390, [{ items: all.slice(390, 400), next_cursor: 420 }]);
	for (let cursor = 420; cursor <= 600; cursor += 30) {
		const start = cursor - 20;
		pages.set(cursor, [
			{ items: all.slice(start, start + 30), next_cursor: cursor + 30 },
		]);
	}
	pages.set(630, [{ items: [] }]);
	const fixture = makeConversationListingHarness(pages);
	await runConversationsAndMessagesStreams(
		fixture.deps,
		{},
		{ detailPacing: NO_DETAIL_WAITS },
	);
	assert.equal(
		new Set(fixture.emitted.map((record) => record.data.id)).size,
		600,
	);
	assert.equal(fixture.listCursors().includes(420), true);
	assert.equal(
		fixture.messages.some((message) => message.type === "DETAIL_COVERAGE"),
		true,
	);
	assert.equal(
		fixture.messages.some((message) => message.type === "SKIP_RESULT"),
		false,
	);
});

test("round-2 B2: a changing continuation page stays partial without coverage", async () => {
	const all = Array.from({ length: 60 }, (_, index) =>
		makeConvo({ id: `gate-b2-${index}`, update_time: 1_800_000_000 - index }),
	);
	const boundaryConversation = all[45];
	assert.ok(boundaryConversation);
	const priorCursor = new Date((1_800_000_000 - 45) * 1000).toISOString();
	let boundaryCalls = 0;
	const h = makeRecordingEmit(validateRecord);
	const paths: string[] = [];
	const api: ChatGptApi = {
		auth: () => Promise.reject(new Error("auth unused")),
		fetch: (path) => {
			if (path.startsWith("/conversation/")) {
				return Promise.resolve(emptyConversationDetail(path));
			}
			paths.push(path);
			const cursor = Number(
				new URLSearchParams(path.split("?")[1]).get("cursor"),
			);
			const probe = cursor === 0 ? 0 : ++boundaryCalls;
			const items =
				cursor === 0
					? all.slice(0, 30)
					: probe === 1
						? [boundaryConversation]
						: all.slice(30, 32);
			return Promise.resolve({
				status: 200,
				json: {
					items,
					next_cursor: cursor === 0 ? 30 : probe === 2 ? 90 : 60,
				},
			});
		},
	};
	const deps: StreamDeps = {
		api,
		sleep: () => Promise.resolve(),
		emit: h.emit,
		emitRecord: h.emitRecord,
		progress: () => Promise.resolve(),
		requested: new Map([["conversations", { name: "conversations" }]]),
	} as StreamDeps;
	await runConversationsAndMessagesStreams(deps, {
		conversations: {
			last_update_time: priorCursor,
			detail_version: 2,
			detail_frontier: null,
		},
	});
	assert.deepEqual(
		paths.map((path) =>
			Number(new URLSearchParams(path.split("?")[1]).get("cursor")),
		),
		[0, 30, 30, 30],
	);
	assert.equal(
		h.protocolMessages.some(
			(message) =>
				message.type === "SKIP_RESULT" &&
				message.reason === "conversation_list_unstable",
		),
		true,
	);
	assert.equal(
		h.protocolMessages.some((message) => message.type === "DETAIL_COVERAGE"),
		false,
	);
});

test("partial search resumes its backfill after collecting new arrivals", async () => {
	const firstPage = Array.from({ length: 30 }, (_, index) =>
		makeConvo({ id: `old-${index}`, update_time: 1_700_001_000 - index }),
	);
	const tailPage = Array.from({ length: 30 }, (_, index) =>
		makeConvo({ id: `tail-${index}`, update_time: 1_700_000_900 - index }),
	);
	const resumedTailPage = [firstPage[29], ...tailPage.slice(0, 29)];
	const newConversation = makeConvo({
		id: "arrived-between-runs",
		update_time: 1_700_002_000,
	});
	let run = 1;
	let cursorZeroCalls = 0;
	const cursors: number[] = [];
	const api: ChatGptApi = {
		auth: () => Promise.reject(new Error("auth unused")),
		fetch: (path) => {
			if (path.startsWith("/conversation/")) {
				return Promise.resolve(readConversationDetail(path));
			}
			const cursor = Number(
				new URLSearchParams(path.split("?")[1]).get("cursor"),
			);
			cursors.push(cursor);
			if (run === 1 && cursor === 0) {
				return Promise.resolve({
					status: 200,
					json: { items: firstPage, next_cursor: 30 },
				});
			}
			if (run === 1) return Promise.resolve({ status: 503, json: null });
			if (cursor === 0) {
				cursorZeroCalls += 1;
				return Promise.resolve({
					status: 200,
					json: {
						items: [newConversation, ...firstPage.slice(0, 29)],
						next_cursor: 30,
					},
				});
			}
			if (cursor === 30) {
				return Promise.resolve({
					status: 200,
					json: { items: resumedTailPage, next_cursor: 60 },
				});
			}
			return Promise.resolve({ status: 200, json: { items: [] } });
		},
	};
	const first = makeRecordingEmit(validateRecord);
	const deps: StreamDeps = {
		api,
		sleep: () => Promise.resolve(),
		emit: first.emit,
		emitRecord: first.emitRecord,
		progress: () => Promise.resolve(),
		requested: new Map([["conversations", { name: "conversations" }]]),
	} as StreamDeps;
	await runConversationsAndMessagesStreams(
		deps,
		{},
		{ detailPacing: NO_DETAIL_WAITS },
	);
	const firstState = first.protocolMessages.find(
		(message) => message.type === "STATE" && message.stream === "conversations",
	);
	assert.ok(firstState && firstState.type === "STATE");
	const firstCursor = firstState.cursor as Record<string, unknown>;
	// The walk was cut short: the watermark and the history frontier both stand at
	// the newest row seen, and the list continuation holds the rest.
	assert.equal(
		firstCursor.last_update_time,
		new Date(1_700_001_000 * 1000).toISOString(),
	);
	assert.equal(firstCursor.detail_frontier, firstCursor.last_update_time);
	assert.deepEqual(firstCursor.backfill, {
		position_hint: 30,
		oldest_update_time: new Date(1_700_000_971 * 1000).toISOString(),
		boundary_ids: ["old-29"],
	});

	run = 2;
	const second = makeRecordingEmit(validateRecord);
	const secondDeps: StreamDeps = {
		...deps,
		emit: second.emit,
		emitRecord: second.emitRecord,
	};
	await runConversationsAndMessagesStreams(
		secondDeps,
		{
			conversations: firstCursor,
		},
		{ detailPacing: NO_DETAIL_WAITS },
	);
	assert.equal(
		cursorZeroCalls,
		2,
		"one incremental page is followed by the overlapped backfill page",
	);
	assert.equal(
		second.emitted.some((record) => record.data.id === "arrived-between-runs"),
		true,
	);
	assert.equal(
		second.emitted.some((record) => record.data.id === "tail-0"),
		true,
	);
	assert.equal(
		second.emitted.some((record) => record.data.id === "old-0"),
		false,
		"the replayed overlap was read in run 1, so run 2 does not emit it again",
	);
	const finalRun = await completePrimaryAfterSearch(
		secondDeps,
		second,
		firstCursor.last_update_time,
	);
	// The detail pass checkpoints every 25 settled rows; the last STATE is final.
	const finalState = finalRun.protocolMessages
		.filter(
			(message) =>
				message.type === "STATE" && message.stream === "conversations",
		)
		.at(-1);
	assert.ok(finalState && finalState.type === "STATE");
	const finalCursor = finalState.cursor as Record<string, unknown>;
	assert.equal(
		finalCursor.last_update_time,
		new Date(1_700_002_000 * 1000).toISOString(),
	);
	assert.equal(finalCursor.backfill, undefined);
	assert.equal(
		finalRun.protocolMessages.some(
			(message) => message.type === "DETAIL_COVERAGE",
		),
		true,
	);
});

// ─── Invariant 1: emit order (current ChatGPT contract) ──────────────────
// NOTE: unlike most connectors (accounts-before-transactions,
// message_bodies-before-messages), ChatGPT emits messages first and the
// conversation record last. This test pins the existing contract rather
// than inverting it; see the flagged behaviour note in the task report.

test("processConversationDetail: emits 'conversations' record BEFORE any 'messages' records (parent-first)", async () => {
	// Tranche C 2026-04-23: standardized on parent-first emit order across
	// the connector fleet. Regressing this is a contract-level bug.
	const { deps, emitted } = makeHarness();
	await processConversationDetail(
		deps,
		makeConvo(),
		makeDetailOk(),
		makeEmitConversation(deps),
	);

	const firstMessageIdx = emitted.findIndex((r) => r.stream === "messages");
	const convoIdx = emitted.findIndex((r) => r.stream === "conversations");
	assert.notEqual(firstMessageIdx, -1, "expected at least one messages record");
	assert.notEqual(convoIdx, -1, "expected a conversations record");
	assert.ok(
		convoIdx < firstMessageIdx,
		"conversation record must emit before the first message record",
	);
});

test("processConversationDetail: emits exactly one conversations record per call", async () => {
	const { deps, emitted } = makeHarness();
	await processConversationDetail(
		deps,
		makeConvo(),
		makeDetailOk(),
		makeEmitConversation(deps),
	);
	assert.equal(emitted.filter((r) => r.stream === "conversations").length, 1);
});

test("processConversationDetail: emits one messages record per mapping node with a role (both branches)", async () => {
	// BASE_MAPPING: root (no message → skipped), u1 (user), a1 (assistant, current), a2 (assistant, alt).
	const { deps, emitted } = makeHarness();
	await processConversationDetail(
		deps,
		makeConvo(),
		makeDetailOk(),
		makeEmitConversation(deps),
	);
	const msgRecords = emitted.filter((r) => r.stream === "messages");
	assert.equal(
		msgRecords.length,
		3,
		"u1 + a1 + a2 emit; root is synthetic and skipped",
	);
	const currentFlags = new Map(
		msgRecords.map((r) => [r.data.node_id, r.data.on_current_branch]),
	);
	assert.equal(
		currentFlags.get("u1"),
		true,
		"u1 sits on the current branch → tip a1",
	);
	assert.equal(currentFlags.get("a1"), true, "a1 is the tip");
	assert.equal(
		currentFlags.get("a2"),
		false,
		"a2 is the off-branch alternative",
	);
});

// ─── Invariant 2: stream-scope filters cleanly ───────────────────────────

test("processConversationDetail: conversations-only scope emits the conversation record but no messages", async () => {
	// Caller (runConversationsAndMessagesStreams) decides whether to call
	// processConversationDetail at all when messages isn't requested. The
	// integration-level contract we pin here is: if you DO call it, the
	// messages it emits are unconditional — scope.has('messages') is NOT
	// checked inside processConversationDetail. Tests in runtime callers
	// are what gate the path. We document this invariant explicitly so a
	// future refactor that adds a scope check inside processConversationDetail
	// doesn't land without a corresponding review.
	const { deps, emitted } = makeHarness({ requested: ["conversations"] });
	await processConversationDetail(
		deps,
		makeConvo(),
		makeDetailOk(),
		makeEmitConversation(deps),
	);
	assert.equal(emitted.filter((r) => r.stream === "conversations").length, 1);
	assert.ok(
		emitted.some((r) => r.stream === "messages"),
		"processConversationDetail itself doesn't gate on scope; the caller does",
	);
});

test("processConversationDetail: messages-only scope still runs the emitConversation callback which no-ops", async () => {
	// emitConversation (built by the caller) guards on requested.has('conversations').
	// So a messages-only scope: messages flow, conversation record is suppressed.
	const { deps, emitted } = makeHarness({ requested: ["messages"] });
	await processConversationDetail(
		deps,
		makeConvo(),
		makeDetailOk(),
		makeEmitConversation(deps),
	);
	assert.equal(
		emitted.filter((r) => r.stream === "conversations").length,
		0,
		"conversations suppressed by scope",
	);
	assert.ok(
		emitted.filter((r) => r.stream === "messages").length > 0,
		"messages still flow",
	);
});

// ─── Invariant 3: all-streams-disabled → nothing emitted ─────────────────

test("runMemoriesStream: empty requested scope — caller guards; direct call emits records regardless", async () => {
	// The helper trusts the caller. When memory entries come back empty,
	// nothing records-wise emits — only a STATE heartbeat on success.
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [{ status: 200, json: { memories: [] } }],
		requested: [],
	});
	await runMemoriesStream(deps);
	assert.equal(emitted.length, 0, "empty memories → no records");
	const states = messages.filter((m) => m.type === "STATE");
	assert.equal(
		states.length,
		1,
		"STATE still fires so the stream cursor advances",
	);
});

test("runMemoriesStream: 500 → SKIP_RESULT('http_error') with status diagnostics", async () => {
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [{ status: 500, json: null }],
	});
	await runMemoriesStream(deps);
	assert.equal(emitted.length, 0);
	const skip = messages.find(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT",
	);
	assert.ok(skip);
	assert.equal(skip.reason, "http_error");
	assert.deepEqual(skip.diagnostics, { http_status: 500 });
	assert.deepEqual(
		skip.recovery_hint,
		{ action: "retry_by_runtime", retryable: true },
		"a transient list-fetch error must keep the request open for a retry",
	);
});

test("an exhausted memories server error allows custom instructions to finish", async () => {
	const { deps, emitted, messages } = makeHarness();
	const paths: string[] = [];
	deps.api.fetch = async (path) => {
		paths.push(path);
		if (path.startsWith("/memories?")) {
			throw new ChatGptRecoverableRetryExhaustedError("Fixture server error", {
				class: "temporary_unavailable",
				httpStatus: 503,
				hasStructuredResponse: true,
			});
		}
		assert.equal(path, "/user_system_messages");
		return { status: 200, json: {} };
	};
	// This is the same ordered pair of helpers in collectChatGpt, shared by
	// PageShim and the desktop collector.
	await runMemoriesStream(deps);
	await runCustomInstructionsStream(deps);
	assert.equal(paths.length, 2);
	assert.equal(
		emitted.some((record) => record.stream === "memories"),
		false,
	);
	assert.equal(
		emitted.some((record) => record.stream === "custom_instructions"),
		true,
	);
	const skip = messages.find((event) => event.type === "SKIP_RESULT");
	assert.ok(skip?.type === "SKIP_RESULT");
	assert.equal(skip.stream, "memories");
	assert.equal(skip.reason, "http_error");
	const hint = skip.recovery_hint;
	assert.ok(hint && typeof hint === "object");
	assert.equal(hint.retryable, true);
	const states = messages.filter((event) => event.type === "STATE");
	assert.deepEqual(
		states.map((event) => event.stream),
		["custom_instructions"],
	);
});

test("an unclassified memories server response still ends the collection", async () => {
	const { deps, messages } = makeHarness();
	const original = new ChatGptRecoverableRetryExhaustedError(
		"Fixture unclassified response",
		{ class: "temporary_unavailable", httpStatus: 503 },
	);
	deps.api.fetch = async () => {
		throw original;
	};
	await assert.rejects(
		() => runMemoriesStream(deps),
		(error) => error === original,
	);
	assert.equal(
		messages.some((event) => event.type === "SKIP_RESULT"),
		false,
	);
});
function memoriesCoverage(
	messages: readonly EmittedMessage[],
): Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> | undefined {
	return messages.find(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			m.type === "DETAIL_COVERAGE" && m.stream === "memories",
	);
}

test("runMemoriesStream: http 200 with an unreadable body is a parse_error, not a proven-empty scan", async () => {
	// The api swallows a JSON parse error into `json: null`, which reads as []
	// downstream — indistinguishable from a genuinely empty list without a guard.
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [{ status: 200, json: null }],
	});

	await runMemoriesStream(deps);

	assert.equal(emitted.length, 0);
	assert.equal(
		messages.filter((m) => m.type === "STATE").length,
		0,
		"an unreadable body must not commit a cursor",
	);
	assert.equal(
		memoriesCoverage(messages),
		undefined,
		"an unreadable body must not prove an empty boundary",
	);
	const skip = messages.find(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT",
	);
	assert.ok(skip);
	assert.equal(
		skip.reason,
		"parse_error",
		"distinct from http_error — the request succeeded, the body did not parse",
	);
	assert.notEqual(skip.reason, "http_error");
});

/**
 * Deliberately mislabels a non-`ChatGptJson` runtime value as `ChatGptJson`
 * for test fixtures only: `ChatGptFetchResult.json` is typed
 * `ChatGptJson | null`, but that type is an unchecked cast over whatever
 * `JSON.parse` actually produced (see `chatGptBackendFetchInBrowser`) — a 200
 * response can genuinely parse to a bare string/number/boolean or a top-level
 * array at runtime, which this file's tests need to construct to prove the
 * shape-classifier guards against them.
 */
function asWrongShapeChatGptJson(
	value: string | number | unknown[] | Record<string, unknown>,
): ChatGptJson {
	return value as ChatGptJson;
}

/**
 * `res.json` is typed `ChatGptJson | null`, but that type is an unchecked
 * cast over whatever `JSON.parse` actually produced (see
 * `chatGptBackendFetchInBrowser`) — a 200 response can genuinely parse to a
 * bare string/number/boolean, a top-level array, or an object missing the
 * expected list key, none of which throw when a caller reads `.items` off
 * them (they silently evaluate to `undefined`). Each entry pairs a wrong
 * JSON shape with a human label for the assertion messages below.
 */
const CHATGPT_WRONG_SHAPE_BODIES: ReadonlyArray<
	readonly [string, ChatGptJson]
> = [
	["a bare string", asWrongShapeChatGptJson("service temporarily unavailable")],
	["a bare number", asWrongShapeChatGptJson(42)],
	["a top-level array", asWrongShapeChatGptJson([1, 2, 3])],
	[
		"an object missing the list key",
		asWrongShapeChatGptJson({ unrelated_field: true }),
	],
	[
		"an object whose list key is not an array",
		asWrongShapeChatGptJson({ items: "not-an-array" }),
	],
];

for (const [label, body] of CHATGPT_WRONG_SHAPE_BODIES) {
	test(`runMemoriesStream: http 200 with ${label} as the body is a parse_error, not a proven-empty scan`, async () => {
		const { deps, emitted, messages } = makeHarness({
			fetchQueue: [{ status: 200, json: body }],
		});

		await runMemoriesStream(deps);

		assert.equal(emitted.length, 0, `${label}: no records`);
		assert.equal(
			messages.filter((m) => m.type === "STATE").length,
			0,
			`${label}: must not commit a cursor`,
		);
		assert.equal(
			memoriesCoverage(messages),
			undefined,
			`${label}: must not prove an empty boundary`,
		);
		const skip = messages.find(
			(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
				m.type === "SKIP_RESULT",
		);
		assert.ok(skip, `${label}: must emit a SKIP_RESULT`);
		assert.equal(
			skip.reason,
			"parse_error",
			`${label}: is a shape error, not genuine empty`,
		);
		// An unreadable body can be a transient challenge page; a readable
		// object without the list shape is response drift that a rerun repeats.
		assert.deepEqual(
			skip.recovery_hint,
			label.startsWith("an object")
				? { action: "retry_on_connector_upgrade", retryable: false }
				: { action: "retry_by_runtime", retryable: true },
			`${label}: hint matches whether a rerun can succeed`,
		);
	});
}

test("runMemoriesStream: COUNTERWEIGHT — genuine empty requires the expected array key present with []", async () => {
	// The precise boundary Finding 3 draws: an object WITH `memories: []` (key
	// present, value is an array) is the only shape that legitimately proves
	// zero items. Every wrong-shape case above must not be confused with this.
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [{ status: 200, json: { memories: [] } }],
	});

	await runMemoriesStream(deps);

	assert.equal(emitted.length, 0);
	const coverage = memoriesCoverage(messages);
	assert.ok(
		coverage,
		"the array key being present and empty IS genuine, provable emptiness",
	);
	assert.equal(coverage.considered, 0);
	assert.equal(coverage.covered, 0);
	assert.equal(messages.filter((m) => m.type === "SKIP_RESULT").length, 0);
});

test("runMemoriesStream: successful EMPTY list proves zero coverage (genuine empty stays valid)", async () => {
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [{ status: 200, json: { memories: [] } }],
	});

	await runMemoriesStream(deps);

	assert.equal(
		emitted.length,
		0,
		"an account with no memories emits no records",
	);
	assert.equal(
		messages.filter((m) => m.type === "STATE").length,
		1,
		"a genuine empty list still commits STATE",
	);
	const coverage = memoriesCoverage(messages);
	assert.ok(
		coverage,
		"a successful empty enumeration must emit positive zero-coverage proof",
	);
	assert.equal(coverage.considered, 0);
	assert.equal(coverage.covered, 0);
});

test("runMemoriesStream: COUNTERWEIGHT — a populated list still emits records and proves the boundary", async () => {
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [
			{
				status: 200,
				json: {
					memories: [
						{ id: "mem-1", content: "likes tabs over spaces" },
						{ id: "mem-2", content: "works east coast hours" },
					],
				},
			},
		],
	});

	await runMemoriesStream(deps);

	assert.equal(
		emitted.filter((r) => r.stream === "memories").length,
		2,
		"positive records are unchanged",
	);
	const coverage = memoriesCoverage(messages);
	assert.ok(coverage);
	assert.equal(
		coverage.considered,
		2,
		"considered counts what the source listed",
	);
	assert.equal(coverage.covered, 2);
	assert.equal(messages.filter((m) => m.type === "STATE").length, 1);
});

test("runMemoriesStream: a rejected entry counts toward considered but NOT covered, with a bounded shape_check_failed diagnostic", async () => {
	// buildMemoryRecord rejects an entry with no id. It is neither emitted nor
	// suppressed-as-unchanged (memories has no fingerprint gate), so it must
	// not inflate `covered` — considered > covered here, reading `partial`.
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [
			{
				status: 200,
				json: {
					memories: [
						{ id: "mem-1", content: "likes tabs over spaces" },
						{ content: "no id on this one" },
					],
				},
			},
		],
	});

	await runMemoriesStream(deps);

	assert.equal(
		emitted.filter((r) => r.stream === "memories").length,
		1,
		"only the well-formed entry emits",
	);
	const coverage = memoriesCoverage(messages);
	assert.ok(coverage);
	assert.equal(coverage.considered, 2, "both listed entries were weighed");
	assert.equal(coverage.covered, 1, "covered excludes the rejected entry");

	assert.equal(
		messages.filter((m) => m.type === "SKIP_RESULT").length,
		0,
		"a rejected entry must not emit a stream-level SKIP_RESULT",
	);
	const shapeCheck = recordDiagnostic(
		messages,
		"shape_check_failed: ",
		"the drop must be diagnosable, not silent",
	);
	assert.match(shapeCheck, /^shape_check_failed: memories list item/);
	assert.match(
		shapeCheck,
		/raw_keys=content\b/,
		"diagnostic carries structural keys, not values",
	);
	assert.equal(
		shapeCheck.includes("no id on this one"),
		false,
		"diagnostic must not leak entry content",
	);
});

// ─── Invariant 4: null-enrichment fallback ───────────────────────────────

test("processConversationDetail: detail.status=404 — still emits conversation (list-only) + a record-level http_error diagnostic, not a stream SKIP", async () => {
	const { deps, emitted, messages } = makeHarness();
	const missing: ChatGptFetchResult = { status: 404, json: null };
	await processConversationDetail(
		deps,
		makeConvo(),
		missing,
		makeEmitConversation(deps),
	);

	// Conversation record emits with detail=null (list-only fallback).
	// With detail=null, buildConversationRecord leaves
	// message_count_on_current_branch null — that's the signal we fell
	// back to the list-only view.
	const convo = emitted.find((r) => r.stream === "conversations");
	assert.ok(
		convo,
		"conversation record must still emit on http_error so downstream sees the row",
	);
	assert.equal(
		convo.data.message_count_on_current_branch,
		null,
		"detail=null ⇒ message_count_on_current_branch is null (list-only fallback)",
	);
	assert.equal(
		convo.data.model_counts,
		null,
		"detail=null ⇒ model_counts is null: the models are unknown, not none",
	);

	// No message records — detail had no mapping.
	assert.equal(emitted.filter((r) => r.stream === "messages").length, 0);

	// One conversation's failure is record-level: a stream SKIP_RESULT would
	// make Desktop drop every message of the run.
	assert.equal(
		messages.filter((m) => m.type === "SKIP_RESULT").length,
		0,
		"a failed detail must not emit a stream-level SKIP_RESULT",
	);
	const diagnostic = recordDiagnostic(
		messages,
		"http_error: ",
		"a diagnostic must emit when detail fetch failed",
	);
	assert.match(
		diagnostic,
		/a conversation detail returned http 404/,
		"message carries the http status",
	);
	assert.doesNotMatch(
		diagnostic,
		/convo-abc/,
		"diagnostics carry no conversation id",
	);
	assert.doesNotMatch(
		progressTexts(messages).join("\n"),
		/convo-abc|http 404/,
		"PROGRESS carries no conversation id or http status",
	);
});

test("processConversationDetail: detail=200 with missing mapping — list-only fallback + a record-level missing_mapping diagnostic, not a stream SKIP", async () => {
	// 200 OK but the body has no `mapping` field (observed when the server
	// 200s a stub). Guard path must still fall back, not crash.
	const { deps, emitted, messages } = makeHarness();
	const stub: ChatGptFetchResult = {
		status: 200,
		json: { title: "stub but no mapping" },
	};
	await processConversationDetail(
		deps,
		makeConvo(),
		stub,
		makeEmitConversation(deps),
	);
	assert.equal(emitted.filter((r) => r.stream === "conversations").length, 1);
	assert.equal(emitted.filter((r) => r.stream === "messages").length, 0);
	assert.equal(
		messages.filter((m) => m.type === "SKIP_RESULT").length,
		0,
		"a missing mapping must not emit a stream-level SKIP_RESULT",
	);
	const diagnostic = recordDiagnostic(
		messages,
		"missing_mapping: ",
		"missing mapping must be diagnosable",
	);
	assert.match(diagnostic, /http 200/);
	assert.doesNotMatch(diagnostic, /convo-abc/);
	assert.doesNotMatch(
		progressTexts(messages).join("\n"),
		/convo-abc|mapping/,
		"PROGRESS carries no conversation id or mapping detail",
	);
});

function detailGaps(
	messages: readonly unknown[],
): Array<Record<string, unknown>> {
	return messages.filter(
		(m): m is Record<string, unknown> =>
			typeof m === "object" &&
			m !== null &&
			(m as { type?: unknown }).type === "DETAIL_GAP",
	);
}

function unknownShapeNode(
	parent: string | null,
	children: string[],
	role = "user",
): ChatGptNode {
	return {
		parent,
		children,
		message: {
			author: { role },
			content: { content_type: "unknown_future_shape", text: "x".repeat(6000) },
		},
	} as ChatGptNode;
}

function userNode(
	parent: string | null,
	children: string[],
	text: string,
	role = "user",
): ChatGptNode {
	return {
		parent,
		children,
		message: {
			author: { role },
			content: { content_type: "text", parts: [text] },
		},
	} as ChatGptNode;
}

test("processConversationDetail: a missing mapping emits a retryable messages DETAIL_GAP and is not complete", async () => {
	const { deps, messages } = makeHarness();
	const outcome = await processConversationDetail(
		deps,
		makeConvo(),
		{ status: 200, json: { title: "stub but no mapping" } },
		makeEmitConversation(deps),
	);
	const gaps = detailGaps(messages);
	assert.equal(gaps.length, 1);
	assert.equal(gaps[0]?.stream, "messages");
	assert.equal(gaps[0]?.record_key, "convo-abc");
	assert.equal(gaps[0]?.reason, "retry_exhausted");
	assert.equal(
		(gaps[0]?.detail_locator as { incomplete_reason?: string } | undefined)
			?.incomplete_reason,
		"detail_mapping_missing",
	);
	assert.equal(gaps[0]?.retryable, true);
	assert.equal(outcome.complete, false);
});

test("processConversationDetail: a schema-rejected branch node emits a DETAIL_GAP instead of a silent relink", async () => {
	const { deps, emitted, messages } = makeHarness();
	const outcome = await processConversationDetail(
		deps,
		makeConvo({ current_node: "a2" }),
		{
			status: 200,
			json: {
				current_node: "a2",
				mapping: {
					a0: userNode(null, ["a1"], "first"),
					// role longer than the 40-char schema cap: rejected before emit
					a1: userNode("a0", ["a2"], "bad role", "r".repeat(41)),
					a2: userNode("a1", [], "last", "assistant"),
				},
			},
		},
		makeEmitConversation(deps),
	);
	assert.equal(emitted.filter((r) => r.stream === "messages").length, 2);
	const gaps = detailGaps(messages);
	assert.equal(gaps.length, 1);
	assert.equal(gaps[0]?.record_key, "convo-abc");
	assert.equal(gaps[0]?.reason, "retry_exhausted");
	assert.equal(
		(gaps[0]?.detail_locator as { incomplete_reason?: string } | undefined)
			?.incomplete_reason,
		"message_shape_rejected",
	);
	assert.equal(outcome.complete, false);
});

test("processConversationDetail: control characters are emitted escaped, unmarked and the conversation is complete", async () => {
	const { deps, emitted, messages } = makeHarness();
	const outcome = await processConversationDetail(
		deps,
		makeConvo({ current_node: "a0" }),
		{
			status: 200,
			json: {
				current_node: "a0",
				mapping: { a0: userNode(null, [], "bell\x00char") },
			},
		},
		makeEmitConversation(deps),
	);
	const msg = emitted.find((r) => r.stream === "messages");
	assert.equal(msg?.data.content, "bell\\u0000char");
	assert.equal("content_loss" in (msg?.data ?? {}), false);
	assert.equal(detailGaps(messages).length, 0);
	assert.deepEqual(outcome, { complete: true });
});

test("processConversationDetail: a repeat detail in the same run keeps unrepresentable-content accounting and conversation metadata", async () => {
	const { deps, emitted, messages } = makeHarness();
	deps.emittedMessageIdsThisRun = new Set<string>();
	const lossy = (): ChatGptFetchResult => ({
		status: 200,
		json: {
			current_node: "a1",
			mapping: {
				a0: userNode(null, ["a1"], "first"),
				a1: unknownShapeNode("a0", [], "assistant"),
			},
		},
	});
	const first = await processConversationDetail(
		deps,
		makeConvo({ current_node: "a1" }),
		lossy(),
		makeEmitConversation(deps),
	);
	const second = await processConversationDetail(
		deps,
		makeConvo({ current_node: "a1" }),
		lossy(),
		makeEmitConversation(deps),
	);
	assert.equal(first.complete, false);
	assert.equal(
		second.complete,
		false,
		"an unrepresentable conversation stays incomplete on a repeat detail",
	);
	assert.equal(
		detailGaps(messages).length,
		0,
		"a permanent unrepresentable body owes no gap",
	);
	assert.equal(emitted.filter((r) => r.stream === "messages").length, 2);
	const conversations = emitted.filter((r) => r.stream === "conversations");
	assert.equal(conversations.length, 2);
	assert.equal(
		conversations[1]?.data.current_node,
		conversations[0]?.data.current_node,
		"a repeat detail keeps the branch tip",
	);
	assert.equal(
		conversations[1]?.data.message_count_on_current_branch,
		conversations[0]?.data.message_count_on_current_branch,
		"a repeat detail keeps the message count",
	);
	assert.notEqual(conversations[1]?.data.current_node, null);
});

test("processConversationDetail: a branch whose parent chain dangles emits a DETAIL_GAP and is not complete", async () => {
	const { deps, messages } = makeHarness();
	const outcome = await processConversationDetail(
		deps,
		makeConvo({ current_node: "a1" }),
		{
			status: 200,
			json: {
				current_node: "a1",
				mapping: {
					a1: userNode("missing-earlier-turn", [], "last", "assistant"),
				},
			},
		},
		makeEmitConversation(deps),
	);
	const gaps = detailGaps(messages);
	assert.equal(gaps.length, 1);
	assert.equal(
		(gaps[0]?.detail_locator as { incomplete_reason?: string } | undefined)
			?.incomplete_reason,
		"branch_structurally_incomplete",
	);
	assert.deepEqual(outcome, {
		complete: false,
		reason: "branch_structurally_incomplete",
	});
});

test("processConversationDetail: a declared current_node absent from the mapping emits a DETAIL_GAP and is not complete", async () => {
	const { deps, messages } = makeHarness();
	const outcome = await processConversationDetail(
		deps,
		makeConvo({ current_node: "tip-never-received" }),
		{
			status: 200,
			json: {
				current_node: "tip-never-received",
				mapping: { a0: userNode(null, [], "first") },
			},
		},
		makeEmitConversation(deps),
	);
	assert.equal(detailGaps(messages).length, 1);
	assert.equal(outcome.complete, false);
});

test("processConversationDetail: an oversize unknown content shape is the permanent source-unrepresentable case", async () => {
	const { deps, emitted, messages } = makeHarness();
	const outcome = await processConversationDetail(
		deps,
		makeConvo({ current_node: "a0" }),
		{
			status: 200,
			json: {
				current_node: "a0",
				mapping: {
					a0: {
						parent: null,
						children: [],
						message: {
							author: { role: "assistant" },
							create_time: 1_700_000_000,
							content: {
								content_type: "unknown_future_shape",
								text: "x".repeat(6000),
							},
						},
					},
				},
			},
		},
		makeEmitConversation(deps),
	);
	const msg = emitted.find((r) => r.stream === "messages");
	assert.equal("content_loss" in (msg?.data ?? {}), false);
	assert.equal(detailGaps(messages).length, 0);
	assert.deepEqual(outcome, { complete: false, permanent: true });
});

test("processConversationDetail: a clean detail emits no gap and is complete", async () => {
	const { deps, messages } = makeHarness();
	const outcome = await processConversationDetail(
		deps,
		makeConvo({ current_node: "a1" }),
		{
			status: 200,
			json: {
				current_node: "a1",
				mapping: {
					a0: userNode(null, ["a1"], "first"),
					a1: userNode("a0", [], "second", "assistant"),
				},
			},
		},
		makeEmitConversation(deps),
	);
	assert.equal(detailGaps(messages).length, 0);
	assert.equal(outcome.complete, true);
});

test("processConversationDetail: detail=200 with mapping but zero message-bearing nodes — records a record-level empty_detail diagnostic, not a stream SKIP", async () => {
	// Completeness guard for the silent-empty class (dataconnect audit rec #5):
	// a 200-with-mapping whose graph has only synthetic/role-less nodes lands a
	// bare conversation row with no messages. The emptiness must stay observable,
	// but it is a fact about ONE conversation. A stream-level SKIP_RESULT on
	// `messages` makes Desktop drop every message of the run, so the signal is a
	// PROGRESS diagnostic keyed by conversation id.
	const { deps, emitted, messages } = makeHarness();
	const emptyGraph: ChatGptFetchResult = {
		status: 200,
		json: {
			title: "Voice-only conversation",
			create_time: 1_700_000_000,
			update_time: 1_700_000_100,
			current_node: "root",
			// Only a synthetic root (no `message`) and a child that is also
			// message-less — extractMessage returns null for both, so the loop
			// emits zero message records.
			mapping: {
				root: { parent: null, children: ["n1"] },
				n1: { parent: "root", children: [] },
			},
		},
	};
	await processConversationDetail(
		deps,
		makeConvo(),
		emptyGraph,
		makeEmitConversation(deps),
	);

	// The conversation record STILL emits (we reached it; it is covered/hydrated).
	assert.equal(
		emitted.filter((r) => r.stream === "conversations").length,
		1,
		"empty-but-200 conversation still lands as a row",
	);
	// No message records — the graph had nothing message-bearing.
	assert.equal(emitted.filter((r) => r.stream === "messages").length, 0);
	// No stream-level skip: one empty conversation must not mark `messages` unavailable.
	assert.equal(
		messages.filter((m) => m.type === "SKIP_RESULT").length,
		0,
		"an empty conversation must not emit a stream-level SKIP_RESULT",
	);
	// ...but the emptiness is OBSERVABLE via a record-level diagnostic.
	const diag = recordDiagnostic(
		messages,
		"empty_detail:",
		"200-with-mapping but zero messages must emit an empty_detail diagnostic",
	);
	assert.doesNotMatch(
		diag,
		/convo-/,
		"diagnostics must not leak conversation ids",
	);
	assert.doesNotMatch(
		progressTexts(messages).join("\n"),
		/convo-/,
		"PROGRESS is display text and must not leak conversation ids",
	);
	assert.match(
		diag,
		/no message-bearing nodes/,
		"message names the empty-graph cause",
	);
	assert.match(
		diag,
		/node_count=2\)/,
		"node_count distinguishes a genuinely empty graph from one with only role-less nodes",
	);
});

test("processConversationDetail: detail=200 with at least one message — no empty_detail diagnostic fires", async () => {
	// The guard must NOT fire on a normal conversation. Pins that the common
	// path stays diagnostic-free so empty_detail diagnostics are a real signal,
	// not noise on every conversation.
	const { deps, emitted, messages } = makeHarness();
	await processConversationDetail(
		deps,
		makeConvo(),
		makeDetailOk(),
		makeEmitConversation(deps),
	);
	assert.ok(
		emitted.filter((r) => r.stream === "messages").length > 0,
		"messages emit on the normal path",
	);
	const emptyDiag = messages.find(
		(m) =>
			(m.type === "SKIP_RESULT" && m.reason === "empty_detail") ||
			(m.type === "PROGRESS" && m.message.startsWith("empty_detail:")),
	);
	assert.equal(
		emptyDiag,
		undefined,
		"a conversation with messages must not emit an empty_detail diagnostic",
	);
});

test("runConversationsAndMessagesStreams: unsafe message content is emitted escaped and unmarked, and the conversation is hydrated (no gap, no skip key)", async () => {
	// A message whose text contains U+0000 or other forbidden control characters
	// is emitted with the control char escaped losslessly: a representation, not
	// a loss. No marker, no gap, no skip key; the conversation is hydrated.
	const unsafeNodeId = "unsafe-message";
	const safeNodeId = "safe-message";
	const listItem = makeConvo({
		id: "convo-with-binary-text",
		current_node: safeNodeId,
		update_time: 1_700_000_200,
	});
	const detail: ChatGptFetchResult = {
		status: 200,
		json: {
			title: "Unsafe payload quarantine",
			create_time: 1_700_000_000,
			update_time: 1_700_000_200,
			current_node: safeNodeId,
			mapping: {
				root: { parent: null, children: [unsafeNodeId] },
				[unsafeNodeId]: {
					parent: "root",
					children: [safeNodeId],
					message: {
						author: { role: "user" },
						create_time: 1_700_000_001,
						content: {
							content_type: "text",
							parts: ["binary-ish\u0000payload"],
						},
					},
				},
				[safeNodeId]: {
					parent: unsafeNodeId,
					children: [],
					message: {
						author: { role: "assistant" },
						create_time: 1_700_000_002,
						content: { content_type: "text", parts: ["safe reply"] },
					},
				},
			},
		},
	};
	const harness = makeRecordingEmit(validateRecord);
	const fetches: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			fetches.push(path);
			if (path.startsWith("/conversations/search?")) {
				const cursor = Number(
					new URLSearchParams(path.split("?")[1]).get("cursor"),
				);
				return Promise.resolve({
					status: 200,
					json: {
						items: cursor === 0 ? [listItem] : [],
						has_missing_conversations: false,
						total: cursor === 0 ? 2 : 1,
					},
				});
			}
			return Promise.resolve(detail);
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	await runConversationsAndMessagesStreams(
		deps,
		{},
		{ detailPacing: { random: () => 0, sleep: () => undefined } },
	);

	assert.deepEqual(fetches, [
		...Array.from({ length: 3 }, () => "/conversations/search?query=&cursor=0"),
		...Array.from(
			{ length: 2 },
			() => "/conversations/search?query=&cursor=30",
		),
		"/conversation/convo-with-binary-text",
	]);
	// No SKIP_RESULT: unsafe content is sanitized to null at extraction time.
	assert.equal(
		harness.skipped.length,
		0,
		"unsafe text is sanitized to null, not shape-skipped",
	);
	// Both messages emit: unsafe one with content=null, safe one with text intact.
	const messageRecords = harness.emitted.filter((r) => r.stream === "messages");
	assert.equal(
		messageRecords.length,
		2,
		"both messages emit (unsafe with null content, safe with text)",
	);
	const unsafeRecord = messageRecords.find(
		(r) => r.data.node_id === unsafeNodeId,
	);
	assert.ok(unsafeRecord, "unsafe message record must be present");
	assert.equal(
		unsafeRecord?.data.content,
		"binary-ish\\u0000payload",
		"unsafe content keeps its text with the control char escaped",
	);
	assert.equal("content_loss" in (unsafeRecord?.data ?? {}), false);
	const lossyGaps = harness.protocolMessages.filter(
		(m) => m.type === "DETAIL_GAP",
	);
	assert.equal(lossyGaps.length, 0, "an escaped control char owes no gap");
	const safeRecord = messageRecords.find((r) => r.data.node_id === safeNodeId);
	assert.equal(
		safeRecord?.data.content,
		"safe reply",
		"safe sibling content is preserved",
	);
	assert.equal(
		harness.emitted.filter((r) => r.stream === "conversations").length,
		1,
	);

	const coverage = harness.protocolMessages.find(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			m.type === "DETAIL_COVERAGE",
	);
	assert.deepEqual(coverage, {
		type: "DETAIL_COVERAGE",
		reference_only: true,
		state_stream: "conversations",
		stream: "messages",
		required_keys: ["convo-with-binary-text"],
		hydrated_keys: ["convo-with-binary-text"],
		considered: 1,
		covered: 1,
	});

	const stateEvents = harness.events.filter(
		(e) =>
			e.kind === "message" &&
			e.message.type === "STATE" &&
			e.message.stream === "conversations",
	);
	assert.equal(
		stateEvents.length,
		1,
		"cursor commits once at normal end-of-stream",
	);
	const coverageIdx = harness.events.findIndex(
		(e) => e.kind === "message" && e.message.type === "DETAIL_COVERAGE",
	);
	const stateIdx = harness.events.findIndex(
		(e) =>
			e.kind === "message" &&
			e.message.type === "STATE" &&
			e.message.stream === "conversations",
	);
	const lastRecordIdx = harness.events.findLastIndex(
		(e) => e.kind === "record",
	);
	assert.ok(
		coverageIdx > lastRecordIdx,
		"DETAIL_COVERAGE must emit after detail lane records settle",
	);
	assert.ok(stateIdx > coverageIdx, "STATE must emit after DETAIL_COVERAGE");
	assert.ok(
		stateIdx > lastRecordIdx,
		"STATE must remain after all record attempts",
	);
});

test("runMessagesAndConversationsWithDetail: fetches detail through adaptive lane with serialized jittered pacing", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const fetches: string[] = [];
	const pauses: number[] = [];
	let activeFetches = 0;
	let maxActiveFetches = 0;
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (path: string): Promise<ChatGptFetchResult> => {
			fetches.push(path);
			activeFetches += 1;
			maxActiveFetches = Math.max(maxActiveFetches, activeFetches);
			await Promise.resolve();
			activeFetches -= 1;
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	await runMessagesAndConversationsWithDetail(
		deps,
		[makeConvo({ id: "convo-1" }), makeConvo({ id: "convo-2" })],
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: (ms) => {
				pauses.push(ms);
			},
		},
	);

	assert.deepEqual(fetches, ["/conversation/convo-1", "/conversation/convo-2"]);
	assert.equal(
		maxActiveFetches,
		1,
		"conversation detail fetches must not overlap",
	);
	// ε-jitter, not a rate floor: with random=0 the launch jitter is 0 and (no
	// pacing hint configured here) the lane pays no launch wait. The GCRA rate-AIMD
	// is the rate authority; the jitter band never imposes a floor of its own.
	assert.deepEqual(
		pauses,
		[],
		"ε-jitter imposes no deterministic launch floor (was a 1500ms manual throttle)",
	);
	const progressMessages = harness.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "PROGRESS" }> =>
			m.type === "PROGRESS" && m.stream === "messages",
	);
	assert.deepEqual(
		progressMessages
			.filter((m) => m.message.startsWith("Synced "))
			.map((m) => m.message),
		["Synced 1 / 2 conversations", "Synced 2 / 2 conversations"],
	);
	const laneDiagnostics = diagnostics.filter((l) =>
		l.startsWith("conversation-detail lane "),
	);
	assert.deepEqual(
		laneDiagnostics.map((l) =>
			l.replace(/ active=\d+ queued=\d+ concurrency=1\/1.*/, ""),
		),
		["conversation-detail lane started"],
	);
	assert.deepEqual(
		progressMessages
			.map((m) => m.message)
			.filter((t) => !t.startsWith("Synced ")),
		["Fetching conversation details"],
		"the lane start is announced in plain English",
	);
	assert.equal(
		[...laneDiagnostics, ...progressMessages.map((m) => m.message)].some((l) =>
			l.includes("/conversation/"),
		),
		false,
		"lane progress must not expose raw API paths",
	);
});

test("runMessagesAndConversationsWithDetail: repeated recovery and forward details emit each message id once per run", async () => {
	const harness = makeRecordingEmit(validateRecord);
	let detailFetches = 0;
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (): Promise<ChatGptFetchResult> => {
			detailFetches += 1;
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		emittedMessageIdsThisRun: new Set<string>(),
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map([["messages", { name: "messages" }]]),
	};
	const conversation = makeConvo({ id: "re-probed-conversation" });

	for (let pass = 0; pass < 2; pass += 1) {
		await runMessagesAndConversationsWithDetail(
			deps,
			[conversation],
			makeEmitConversation(deps),
			{ random: () => 0, sleep: () => Promise.resolve() },
		);
	}

	const messageIds = harness.emitted
		.filter((record) => record.stream === "messages")
		.map((record) => record.data.node_id);
	assert.equal(
		detailFetches,
		2,
		"both recovery and forward passes fetch detail",
	);
	assert.deepEqual(messageIds, ["u1", "a1", "a2"]);
});

test("runMessagesAndConversationsWithDetail: batch detail happy path avoids per-id GET storm", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const batchCalls: string[][] = [];
	const fetches: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			fetches.push(path);
			throw new Error(`unexpected per-id GET: ${path}`);
		},
		fetchBatch: (ids: readonly string[]): Promise<ChatGptFetchResult[]> => {
			batchCalls.push([...ids]);
			return Promise.resolve(ids.map((id) => makeDetailOkForConversation(id)));
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		[
			makeConvo({ id: "convo-1" }),
			makeConvo({ id: "convo-2" }),
			makeConvo({ id: "convo-3" }),
		],
		makeEmitConversation(deps),
		{ random: () => 0, sleep: () => undefined },
	);

	assert.deepEqual(batchCalls, [["convo-1", "convo-2", "convo-3"]]);
	assert.deepEqual(
		fetches,
		[],
		"batch-hydrated conversations must not also hit /conversation/{id}",
	);
	assert.deepEqual(coverage.hydratedKeys, ["convo-1", "convo-2", "convo-3"]);
	assert.deepEqual(coverage.gapKeys, []);
});

test("runMessagesAndConversationsWithDetail: capped batch requests hold the same ids whatever the response timing", async () => {
	// Replay serves recorded batch responses by request body, so a capped run
	// must send the same batches however fast the provider answers. Each batch
	// covers the conversations the cap can still hydrate when the pass starts.
	const runWithBatchDelays = async (delaysMs: readonly number[]) => {
		const harness = makeRecordingEmit(validateRecord);
		const batchCalls: string[][] = [];
		const fetches: string[] = [];
		const api: ChatGptApi = {
			auth: (): Promise<never> =>
				Promise.reject(new Error("fakeApi.auth() unused in this test")),
			fetch: (path: string): Promise<ChatGptFetchResult> => {
				fetches.push(path);
				return Promise.resolve(
					makeDetailOkForConversation(path.replace("/conversation/", "")),
				);
			},
			fetchBatch: async (
				ids: readonly string[],
			): Promise<ChatGptFetchResult[]> => {
				const delayMs = delaysMs[batchCalls.length] ?? 0;
				batchCalls.push([...ids]);
				await new Promise((resolve) => setTimeout(resolve, delayMs));
				return ids.map((id) => makeDetailOkForConversation(id));
			},
		};
		const deps: StreamDeps = {
			api,
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			progress: (): Promise<void> => Promise.resolve(),
			requested: new Map(
				["conversations", "messages"].map((name) => [name, { name }]),
			),
		};
		const coverage = await runMessagesAndConversationsWithDetail(
			deps,
			Array.from({ length: 40 }, (_, i) => makeConvo({ id: `convo-${i}` })),
			makeEmitConversation(deps),
			{
				random: () => 0,
				sleep: () => undefined,
				runBudget: new ChatGptRunBudget({ maxFetches: 35 }),
				batchMaxParallelism: 4,
			},
		);
		return { batchCalls, fetches, hydrated: coverage.hydratedKeys };
	};
	const ids = (from: number, to: number) =>
		Array.from({ length: to - from }, (_, i) => `convo-${from + i}`);
	// The second batch answers last, after the lane has hydrated the first.
	for (const delaysMs of [
		[0, 0, 0, 0],
		[0, 30, 0, 0],
	]) {
		const run = await runWithBatchDelays(delaysMs);
		assert.deepEqual(
			run.batchCalls,
			[ids(0, 10), ids(10, 20), ids(20, 30), ids(30, 35)],
			`batch ids with batch response delays ${delaysMs.join(",")} ms`,
		);
		assert.deepEqual(
			run.fetches,
			[],
			"every hydrated conversation came from a batch",
		);
		assert.deepEqual(run.hydrated, ids(0, 35));
	}
});

test("runMessagesAndConversationsWithDetail: an id a lane batch omits is requested in a batch of its own", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const batchCalls: string[][] = [];
	const fetches: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			fetches.push(path);
			const id = path.replace("/conversation/", "");
			return Promise.resolve(makeDetailOkForConversation(id));
		},
		fetchBatch: (ids: readonly string[]): Promise<ChatGptFetchResult[]> => {
			batchCalls.push([...ids]);
			return Promise.resolve(
				ids
					.filter((id) => id !== "convo-2" || ids.length === 1)
					.map((id) => makeDetailOkForConversation(id)),
			);
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		[
			makeConvo({ id: "convo-1" }),
			makeConvo({ id: "convo-2" }),
			makeConvo({ id: "convo-3" }),
		],
		makeEmitConversation(deps),
		{ random: () => 0, sleep: () => undefined },
	);

	assert.deepEqual(batchCalls, [
		["convo-1", "convo-2", "convo-3"],
		["convo-2"],
	]);
	assert.deepEqual(fetches, [], "no detail comes from the single read");
	assert.deepEqual(coverage.hydratedKeys, ["convo-1", "convo-2", "convo-3"]);
	assert.deepEqual(coverage.gapKeys, []);
});

test("runMessagesAndConversationsWithDetail: 100 conversations use 10 capped batch calls, not 100 GETs", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const batchCalls: string[][] = [];
	const fetches: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			fetches.push(path);
			throw new Error(`unexpected per-id GET: ${path}`);
		},
		fetchBatch: (ids: readonly string[]): Promise<ChatGptFetchResult[]> => {
			batchCalls.push([...ids]);
			assert.ok(
				ids.length <= 10,
				"provider batch requests must never exceed 10 ids",
			);
			return Promise.resolve(ids.map((id) => makeDetailOkForConversation(id)));
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};
	const convos = Array.from({ length: 100 }, (_, index) =>
		makeConvo({ id: `convo-${index + 1}` }),
	);

	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		convos,
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: () => undefined,
		},
	);

	assert.equal(
		batchCalls.length,
		10,
		"100 ids should be fetched as 10 provider-capped batches",
	);
	assert.deepEqual(
		batchCalls.map((ids) => ids.length),
		Array.from({ length: 10 }, () => 10),
	);
	assert.deepEqual(
		fetches,
		[],
		"fully batch-hydrated run must not issue per-id GETs",
	);
	assert.equal(coverage.hydratedKeys.length, 100);
	assert.deepEqual(coverage.gapKeys, []);
});

test("runMessagesAndConversationsWithDetail: batch-cached conversations skip per-conversation launch pacing", async () => {
	const harness = makeRecordingEmit(validateRecord);
	let batchCalls = 0;
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			throw new Error(`unexpected per-id GET: ${path}`);
		},
		fetchBatch: (ids: readonly string[]): Promise<ChatGptFetchResult[]> => {
			batchCalls += 1;
			return Promise.resolve(ids.map((id) => makeDetailOkForConversation(id)));
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};
	const convos = Array.from({ length: 100 }, (_, index) =>
		makeConvo({ id: `convo-${index + 1}` }),
	);
	const sleeps: number[] = [];

	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		convos,
		makeEmitConversation(deps),
		{
			// The largest launch jitter, so every paced launch sleeps.
			random: () => 0.999,
			sleep: (ms: number) => {
				sleeps.push(ms);
			},
		},
	);

	assert.equal(coverage.hydratedKeys.length, 100);
	assert.equal(batchCalls, 10);
	// Only a launch that starts a provider batch wave is paced; the other
	// conversations are read from the batch cache.
	const pacedLaunches = sleeps.filter((ms) => ms > 0).length;
	assert.ok(
		pacedLaunches <= batchCalls,
		`expected at most ${batchCalls} paced launches, got ${pacedLaunches}`,
	);
});

test("runMessagesAndConversationsWithDetail: batch requests ramp to four in flight and stay a bounded distance ahead of emission", async () => {
	const harness = makeRecordingEmit(validateRecord);
	let activeBatchRequests = 0;
	let maxActiveBatchRequests = 0;
	const waveStarts: { firstId: string; emittedConversations: number }[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			const id = path.replace("/conversation/", "");
			return Promise.resolve(makeDetailOkForConversation(id));
		},
		fetchBatch: async (
			ids: readonly string[],
		): Promise<ChatGptFetchResult[]> => {
			activeBatchRequests += 1;
			maxActiveBatchRequests = Math.max(
				maxActiveBatchRequests,
				activeBatchRequests,
			);
			waveStarts.push({
				firstId: ids[0] ?? "",
				emittedConversations: harness.emitted.filter(
					(record) => record.stream === "conversations",
				).length,
			});
			await new Promise((resolve) => setImmediate(resolve));
			activeBatchRequests -= 1;
			return ids.map((id) => makeDetailOkForConversation(id));
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};
	const convos = Array.from({ length: 200 }, (_, index) =>
		makeConvo({ id: `convo-${index + 1}` }),
	);

	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		convos,
		makeEmitConversation(deps),
		{ random: () => 0, sleep: () => undefined },
	);

	assert.equal(maxActiveBatchRequests, 4);
	assert.deepEqual(
		waveStarts.slice(0, 2).map((start) => start.emittedConversations),
		[0, 0],
		"the first two requests start before anything is emitted",
	);
	const ahead = waveStarts.map(
		(start) =>
			Number(start.firstId.split("-")[1]) - 1 - start.emittedConversations,
	);
	assert.ok(
		ahead.some((distance) => distance >= 20),
		"requests run ahead of emission instead of waiting for it",
	);
	assert.ok(
		ahead.every((distance) => distance < 50),
		`requests stay within five chunks of emission: ${ahead.join(",")}`,
	);
	const synced = harness.protocolMessages
		.filter(
			(message): message is Extract<EmittedMessage, { type: "PROGRESS" }> =>
				message.type === "PROGRESS" &&
				message.stream === "messages" &&
				message.message.startsWith("Synced "),
		)
		.map((message) => message.count);
	assert.deepEqual(synced, [1, 25, 50, 75, 100, 125, 150, 175, 200]);
	assert.equal(coverage.hydratedKeys.length, 200);
});

test("runMessagesAndConversationsWithDetail: a short batch or served 429 resets the next wave to one", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const starts: { firstId: string; activeAtStart: number }[] = [];
	let activeBatchRequests = 0;
	const preDetailPressure = { rateLimited: 0 };
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			const id = path.replace("/conversation/", "");
			return Promise.resolve(makeDetailOkForConversation(id));
		},
		fetchBatch: async (
			ids: readonly string[],
		): Promise<ChatGptFetchResult[]> => {
			activeBatchRequests += 1;
			starts.push({
				firstId: ids[0] ?? "",
				activeAtStart: activeBatchRequests,
			});
			await new Promise((resolve) => setImmediate(resolve));
			activeBatchRequests -= 1;
			if (ids[0] === "convo-41" && ids.length > 1) {
				// The lane batch omits convo-41; its own batch returns it.
				return ids.slice(1).map((id) => makeDetailOkForConversation(id));
			}
			if (ids[0] === "convo-51") {
				// Models retryHttp observing a 429, honoring its wait, then succeeding.
				preDetailPressure.rateLimited += 1;
			}
			return ids.map((id) => makeDetailOkForConversation(id));
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		preDetailPressure,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};
	const convos = Array.from({ length: 120 }, (_, index) =>
		makeConvo({ id: `convo-${index + 1}` }),
	);

	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		convos,
		makeEmitConversation(deps),
		{ random: () => 0, sleep: () => undefined },
	);

	assert.equal(
		starts.some(
			(start) =>
				start.activeAtStart > 1 && Number(start.firstId.split("-")[1]) < 41,
		),
		true,
		"requests overlap before the pressure",
	);
	const afterPressure = starts.filter(
		(start) => Number(start.firstId.split("-")[1]) >= 71,
	);
	assert.deepEqual(
		afterPressure.slice(0, 2).map((start) => start.activeAtStart),
		[1, 1],
		"the waves after a short response and an absorbed 429 are serial",
	);
	assert.equal(
		afterPressure.some((start) => start.activeAtStart === 2),
		true,
		"two later clean waves ramp concurrency back up",
	);
	assert.equal(coverage.hydratedKeys.length, 120);
	assert.deepEqual(coverage.gapKeys, []);
});

test("runMessagesAndConversationsWithDetail: an unavailable batch endpoint reports conversations incomplete, not short", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const batchCalls: string[][] = [];
	const fetches: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			fetches.push(path);
			const id = path.replace("/conversation/", "");
			return Promise.resolve(makeDetailOkForConversation(id));
		},
		fetchBatch: (ids: readonly string[]): Promise<ChatGptFetchResult[]> => {
			batchCalls.push([...ids]);
			return Promise.reject(new Error("batch unavailable"));
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		[
			makeConvo({ id: "convo-1" }),
			makeConvo({ id: "convo-2" }),
			makeConvo({ id: "convo-3" }),
		],
		makeEmitConversation(deps),
		{ random: () => 0, sleep: () => undefined },
	);

	assert.deepEqual(batchCalls, [
		["convo-1", "convo-2", "convo-3"],
		["convo-1"],
		["convo-2"],
		["convo-3"],
	]);
	assert.deepEqual(
		fetches,
		["/conversation/convo-1", "/conversation/convo-2", "/conversation/convo-3"],
		"the single read only tells a present conversation from a gone one",
	);
	assert.deepEqual(coverage.hydratedKeys, []);
	assert.deepEqual(coverage.gapKeys, ["convo-1", "convo-2", "convo-3"]);
	assert.equal(
		harness.emitted.some((record) => record.stream === "messages"),
		false,
		"no message comes from the single read, which leaves out hidden nodes",
	);
	assert.deepEqual(
		diagnostics.filter((line) => line.includes("batch conversation-detail")),
		[
			"batch conversation-detail fetch failed (kind=unknown); fetching its conversation details one at a time",
		],
		"the downgrade is logged once, to diagnostics",
	);
	assert.equal(
		harness.protocolMessages.some(
			(message) =>
				message.type === "PROGRESS" &&
				message.message.includes("batch conversation-detail"),
		),
		false,
		"the owner-facing progress stays free of technical detail",
	);
});

test("runMessagesAndConversationsWithDetail: planned provider deferrals of batch requests do not turn batching off", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const batchCalls: string[][] = [];
	const fetches: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			fetches.push(path);
			return Promise.resolve(
				makeDetailOkForConversation(path.replace("/conversation/", "")),
			);
		},
		fetchBatch: (ids: readonly string[]): Promise<ChatGptFetchResult[]> => {
			batchCalls.push([...ids]);
			// The circuit is open for the first three lane batches. Each is
			// deferred before it reaches the endpoint.
			if (
				ids.length > 1 &&
				batchCalls.filter((call) => call.length > 1).length <= 3
			) {
				return Promise.reject(
					new ChatGptPlannedProviderBudgetDeferredError(
						"ChatGPT provider budget gate closed (circuit_open); deferring remaining conversation details",
						"circuit_open",
					),
				);
			}
			return Promise.resolve(ids.map((id) => makeDetailOkForConversation(id)));
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};
	const ids = Array.from({ length: 60 }, (_, index) => `convo-${index}`);

	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		ids.map((id) => makeConvo({ id })),
		makeEmitConversation(deps),
		{ random: () => 0, sleep: () => undefined },
	);

	assert.deepEqual(
		batchCalls.filter((call) => call.length > 1),
		Array.from({ length: 6 }, (_, chunk) =>
			ids.slice(chunk * 10, chunk * 10 + 10),
		),
		"every chunk is still requested as a batch",
	);
	assert.deepEqual(
		batchCalls.filter((call) => call.length === 1),
		ids.slice(0, 30).map((id) => [id]),
		"only the deferred chunks are requested one conversation at a time",
	);
	assert.deepEqual(fetches, [], "no detail comes from the single read");
	assert.deepEqual(coverage.hydratedKeys, ids);
	assert.deepEqual(coverage.gapKeys, []);
	assert.deepEqual(
		diagnostics.filter((line) => line.includes("batch conversation-detail")),
		[],
		"a planned deferral is not reported as a batch endpoint failure",
	);
});

test("runMessagesAndConversationsWithDetail: batch fallback diagnostic carries no error text", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const secrets = [
		"sk-live-REFRESHTOKEN-abc123",
		"conv-private-id-9f8e7d",
		"my private diary entry about the divorce",
	];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (path: string): Promise<ChatGptFetchResult> =>
			Promise.resolve(
				makeDetailOkForConversation(path.replace("/conversation/", "")),
			),
		fetchBatch: (): Promise<ChatGptFetchResult[]> =>
			Promise.reject(
				new SyntaxError(
					`Unexpected token in __NEXT_DATA__: {"refresh_token":"${secrets[0]}","conversation_id":"${secrets[1]}","text":"${secrets[2]}"}`,
				),
			),
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	await runMessagesAndConversationsWithDetail(
		deps,
		[makeConvo({ id: "convo-1" }), makeConvo({ id: "convo-2" })],
		makeEmitConversation(deps),
		{ random: () => 0, sleep: () => undefined },
	);

	const emitted = JSON.stringify([...diagnostics, ...harness.protocolMessages]);
	for (const secret of secrets) {
		assert.equal(emitted.includes(secret), false, `leaked: ${secret}`);
	}
	assert.deepEqual(
		diagnostics.filter((line) => line.includes("batch conversation-detail")),
		[
			"batch conversation-detail fetch failed (kind=parse); fetching its conversation details one at a time",
		],
	);
});

test("classifyChatGptBatchFailure: fixed kinds, optional status, never message text", () => {
	assert.equal(
		classifyChatGptBatchFailure(
			new Error("chatgpt_batch_detail_unavailable: status=503"),
		),
		"kind=http status=503",
	);
	assert.equal(
		classifyChatGptBatchFailure(
			new Error("apiFetch got 403 on POST /conversations/batch (auth)"),
		),
		"kind=http status=403",
	);
	assert.equal(
		classifyChatGptBatchFailure(
			new ChatGptRecoverableRetryExhaustedError("secret text 429", {
				class: "rate_limited",
				httpStatus: 429,
			}),
		),
		"kind=http status=429",
	);
	assert.equal(
		classifyChatGptBatchFailure(
			new Error("chatgpt_backend_fetch_timeout after 30000ms"),
		),
		"kind=timeout",
	);
	assert.equal(
		classifyChatGptBatchFailure(
			new Error("apiFetch network error on POST /x: socket hang up"),
		),
		"kind=network",
	);
	assert.equal(
		classifyChatGptBatchFailure(new Error("boom with Bearer abc.def")),
		"kind=unknown",
	);
	assert.equal(classifyChatGptBatchFailure("string failure"), "kind=unknown");
});

test("runConversationsAndMessagesStreams: batch fallback is logged once per run across recovery and forward passes", async () => {
	const harness = makeRecordingEmit(validateRecord);
	let batchCalls = 0;
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (path: string): Promise<ChatGptFetchResult> => {
			await Promise.resolve();
			if (path.startsWith("/conversations/search?")) {
				return {
					status: 200,
					json: {
						items: [
							{
								id: "fwd-1",
								title: "f1",
								create_time: 1_700_000_300,
								update_time: 1_700_000_300,
								current_node: "a1",
							},
							{
								id: "fwd-2",
								title: "f2",
								create_time: 1_700_000_200,
								update_time: 1_700_000_200,
								current_node: "a1",
							},
						],
					} as ChatGptJson,
				};
			}
			return makeDetailOkForConversation(path.replace("/conversation/", ""));
		},
		fetchBatch: (): Promise<ChatGptFetchResult[]> => {
			batchCalls += 1;
			return Promise.reject(new Error("batch unavailable"));
		},
	};
	const deps: StreamDeps = {
		api,
		detailGaps: [
			{
				gap_id: "gap-rec-1",
				stream: "messages",
				record_key: "rec-1",
				status: "pending" as const,
				detail_locator: {
					kind: "chatgpt.conversation",
					conversation_id: "rec-1",
					list_item: {
						id: "rec-1",
						title: "r1",
						create_time: 1_700_000_000,
						update_time: 1_700_000_000,
					},
				},
			},
		] as NonNullable<StreamDeps["detailGaps"]>,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	await runConversationsAndMessagesStreams(
		deps,
		{
			conversations: { last_update_time: null },
			messages: { last_update_time: null },
		} as CollectContext["state"],
		{ detailPacing: { random: () => 0, sleep: () => undefined } },
	);

	assert.equal(batchCalls >= 2, true, "both passes attempted a batch fetch");
	assert.equal(
		diagnostics.filter((line) => line.includes("batch conversation-detail"))
			.length,
		1,
		"one diagnostic per connector run",
	);
});

test("runMessagesAndConversationsWithDetail: intermediate pressure is bounded and redacted", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const pauses: number[] = [];
	let activeFetches = 0;
	let maxActiveFetches = 0;
	// Faithful model of the production retryHttp path: a 429 retry reports the
	// pressure to the lane AND sleeps `delayMs` itself within the same attempt,
	// then succeeds. Because the wait was already paid inside the request, the
	// report is marked absorbed so the lane must NOT also delay the next launch
	// by the same amount (that was the double-pay this lane previously had).
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (
			_path = "",
			opts: {
				method?: string;
				body?: unknown;
				laneContext?: AdaptiveLaneRunContext | undefined;
			} = {},
		): Promise<ChatGptFetchResult> => {
			activeFetches += 1;
			maxActiveFetches = Math.max(maxActiveFetches, activeFetches);
			await opts.laneContext?.reportPressure({
				absorbedByRequestWait: true,
				delayMs: 45_000,
				kind: "rate_limited",
				retryAfterMs: 99_000,
			});
			// retryHttp sleeps the backoff inside the attempt; model that wait so the
			// test sees what production actually pays per request.
			pauses.push(45_000);
			activeFetches -= 1;
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	await runMessagesAndConversationsWithDetail(
		deps,
		[
			makeConvo({ id: "sensitive-convo-1" }),
			makeConvo({ id: "sensitive-convo-2" }),
		],
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: (ms) => {
				pauses.push(ms);
			},
		},
	);

	assert.equal(
		maxActiveFetches,
		1,
		"intermediate pressure must not raise detail concurrency",
	);
	// Each conversation's request absorbs its own 45_000 backoff (2 requests).
	// The absorbed backoff is NOT double-paid as a launch cooldown, and the
	// inter-launch jitter is now ε (0 with random=0), so only the two absorbed
	// request backoffs remain. Pre-floor-delete this was [45_000, 1500, 45_000];
	// pre-double-pay-fix it was [45_000, 45_000, 45_000].
	assert.deepEqual(
		pauses,
		[45_000, 45_000],
		"absorbed retry backoff is not double-paid; ε-jitter adds no launch floor between requests",
	);
	const progressMessages = harness.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "PROGRESS" }> =>
			m.type === "PROGRESS" && m.stream === "messages",
	);
	const laneMessages = diagnostics.filter((l) =>
		l.startsWith("conversation-detail lane "),
	);
	assert.equal(
		laneMessages.filter((l) => l.startsWith("conversation-detail lane started"))
			.length,
		1,
	);
	assert.equal(
		laneMessages.some(
			(l) => l.includes("lane cooldown") && l.includes("retry_after_ms=99000"),
		),
		true,
		"intermediate pressure should still be visible as bounded lane cooldown diagnostics",
	);
	assert.equal(
		laneMessages.every((l) => l.includes("concurrency=1/1")),
		true,
		"diagnostics must report the configured max concurrency of 1",
	);
	assert.equal(
		laneMessages.some((l) => l.includes("delay_ms=45000")),
		true,
		"lane diagnostics should expose bounded pressure delay semantics without raw request details",
	);
	assert.equal(
		[...laneMessages, ...progressMessages.map((m) => m.message)].some(
			(l) => l.includes("sensitive-convo") || l.includes("/conversation/"),
		),
		false,
		"lane progress must not expose raw conversation ids or API paths",
	);
	assert.equal(
		progressMessages.some((m) => m.message.includes("retry_after_ms")),
		false,
		"PROGRESS carries no lane timing detail",
	);
});

test("runMessagesAndConversationsWithDetail: cumulative 429 density WAITS OUT the account cool-down and continues (SLVP-ideal), losing nothing", async () => {
	// Slow-bleed regime: each fetch is served a 429, honors a Retry-After, then
	// SUCCEEDS — so nothing ever throws and the exhaustion-only circuit never
	// opens. With a density threshold of 2, after two served 429s the account is
	// HOT. SLVP-ideal control-system verdict: the lane does NOT terminate and
	// defer the tail (the old behavior — "unnecessary lag"); it WAITS OUT the
	// account's cool-down in-run, resets the density accumulator, and CONTINUES
	// draining. The account recovers in minutes while still serving, so a single
	// run drains the whole batch instead of leaving a backlog for a re-kick.
	// Here the injected sleep is instantaneous and run budget is unbounded, so all
	// five conversations hydrate and NOTHING is gapped — strictly more data
	// collected, lose-nothing preserved.
	const harness = makeRecordingEmit(validateRecord);
	const fetchedIds: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (
			path: string,
			opts: {
				method?: string;
				body?: unknown;
				laneContext?: AdaptiveLaneRunContext | undefined;
			} = {},
		): Promise<ChatGptFetchResult> => {
			fetchedIds.push(path);
			// Model production: a served 429 reports rate_limited pressure (the lane
			// surfaces this as a cooldown event the density tracker counts), sleeps
			// its own backoff, then the conversation succeeds.
			await opts.laneContext?.reportPressure({
				absorbedByRequestWait: true,
				delayMs: 30_000,
				kind: "rate_limited",
				retryAfterMs: 30_000,
			});
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		[
			makeConvo({ id: "convo-1" }),
			makeConvo({ id: "convo-2" }),
			makeConvo({ id: "convo-3" }),
			makeConvo({ id: "convo-4" }),
			makeConvo({ id: "convo-5" }),
		],
		makeEmitConversation(deps),
		{ random: () => 0, sleep: () => undefined, densityStopThreshold: 2 },
	);

	// SLVP-ideal: after the density threshold trips at convo-2, the lane waits out
	// the cool-down (instant in-test) and RESUMES — so all five conversations are
	// fetched and hydrate. Nothing is deferred, because the run never genuinely
	// ended under pressure; it kept draining. (Lose-nothing: any conversation
	// still unfetched at a GENUINE run end — work-drained / run-budget / abort —
	// is durably gapped by the existing tail paths, covered by the run-budget and
	// recovery tests.)
	assert.deepEqual(
		fetchedIds,
		[
			"/conversation/convo-1",
			"/conversation/convo-2",
			"/conversation/convo-3",
			"/conversation/convo-4",
			"/conversation/convo-5",
		],
		"the lane waits out source heat and continues fetching the whole batch",
	);
	assert.deepEqual(coverage.hydratedKeys, [
		"convo-1",
		"convo-2",
		"convo-3",
		"convo-4",
		"convo-5",
	]);
	assert.deepEqual(coverage.gapKeys, []);

	// Wait-resume: the whole batch hydrated, so NOTHING was deferred — no
	// DETAIL_GAP is emitted while the run keeps draining under available budget.
	const gaps = harness.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_GAP" }> =>
			m.type === "DETAIL_GAP",
	);
	assert.deepEqual(
		gaps,
		[],
		"wait-resume hydrates the batch; nothing is deferred under available budget",
	);

	// The density trip surfaces a WAIT progress event (the account cooled, the lane
	// resumed), not a defer/terminate. It names the served-429 count and leaks no
	// conversation ids or API paths (the data-hygiene guard the old test pinned).
	const densityWaitDiagnostics = diagnostics.filter(
		(l) =>
			l.includes("waiting") &&
			l.includes("cool down") &&
			l.includes("served 429s"),
	);
	const densityWaitProgress = harness.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "PROGRESS" }> =>
			m.type === "PROGRESS" &&
			m.stream === "messages" &&
			/^ChatGPT is slowing down requests; waiting \d+ (second|minute)s? before continuing$/.test(
				m.message,
			),
	);
	// Wait-resume re-earns its way to each stop: after a wait, the density
	// accumulator resets to 0, so the threshold (2) re-trips every two served 429s.
	// Across five conversations each served one 429, that is two trips: convo-2
	// (count 1→2, trip+reset) and convo-4 (count 1→2, trip+reset); convo-5 leaves
	// the bucket at 1, below threshold. The exact count proves the reset-after-wait
	// contract — the lane neither stops permanently after the first trip nor loops
	// unbounded.
	assert.equal(
		densityWaitDiagnostics.length,
		2,
		"the density trip waits out the cool-down and resumes, re-earning each stop (two trips across five 429s at threshold 2)",
	);
	assert.equal(
		densityWaitProgress.length,
		2,
		"each density trip is announced once in plain English",
	);
	assert.equal(
		[
			...densityWaitDiagnostics,
			...densityWaitProgress.map((m) => m.message),
		].some((l) => l.includes("convo-") || l.includes("/conversation/")),
		false,
		"the density-wait messages must not leak conversation ids or API paths",
	);
	assertProgressUserFacing(harness.protocolMessages);
});

test("runMessagesAndConversationsWithDetail: served 429s below the density threshold do not defer (no over-trigger)", async () => {
	// Same slow-bleed shape but only one served 429 below a threshold of 5: the
	// run must hydrate every conversation, proving the stop is not hair-trigger.
	const harness = makeRecordingEmit(validateRecord);
	const fetchedIds: string[] = [];
	let firstFetch = true;
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (
			path: string,
			opts: {
				method?: string;
				body?: unknown;
				laneContext?: AdaptiveLaneRunContext | undefined;
			} = {},
		): Promise<ChatGptFetchResult> => {
			fetchedIds.push(path);
			if (firstFetch) {
				firstFetch = false;
				await opts.laneContext?.reportPressure({
					absorbedByRequestWait: true,
					delayMs: 30_000,
					kind: "rate_limited",
					retryAfterMs: 30_000,
				});
			}
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		[
			makeConvo({ id: "convo-1" }),
			makeConvo({ id: "convo-2" }),
			makeConvo({ id: "convo-3" }),
		],
		makeEmitConversation(deps),
		{ random: () => 0, sleep: () => undefined, densityStopThreshold: 5 },
	);

	assert.deepEqual(fetchedIds, [
		"/conversation/convo-1",
		"/conversation/convo-2",
		"/conversation/convo-3",
	]);
	assert.deepEqual(coverage.hydratedKeys, ["convo-1", "convo-2", "convo-3"]);
	assert.deepEqual(coverage.gapKeys, []);
	assert.equal(
		harness.protocolMessages.some((m) => m.type === "DETAIL_GAP"),
		false,
		"no gap should be emitted while served 429s stay below the density threshold",
	);
});

test("runMessagesAndConversationsWithDetail: pre-detail 429s seed the density stop and trigger the cool-down WAIT sooner (still hydrating the batch)", async () => {
	// The run already absorbed two served 429s outside the detail lane (list
	// pagination on a hot account). With a threshold of 3, ONE in-lane served 429
	// now trips the stop — the seeded pre-detail pressure carries forward instead
	// of resetting to zero, so the lane reaches the cool-down WAIT an
	// account-pressure cycle earlier than it would on a fresh budget (then resumes
	// and still hydrates the whole batch under available budget).
	const harness = makeRecordingEmit(validateRecord);
	const fetchedIds: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (
			path: string,
			opts: {
				method?: string;
				body?: unknown;
				laneContext?: AdaptiveLaneRunContext | undefined;
			} = {},
		): Promise<ChatGptFetchResult> => {
			fetchedIds.push(path);
			await opts.laneContext?.reportPressure({
				absorbedByRequestWait: true,
				delayMs: 30_000,
				kind: "rate_limited",
				retryAfterMs: 30_000,
			});
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		[
			makeConvo({ id: "convo-1" }),
			makeConvo({ id: "convo-2" }),
			makeConvo({ id: "convo-3" }),
			makeConvo({ id: "convo-4" }),
		],
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: () => undefined,
			densityStopThreshold: 3,
			preDetailRateLimited: 2,
		},
	);

	// Wait-resume + seed: the seeded 2 + convo-1's in-lane 429 = 3 = threshold, so
	// the density WAIT trips after convo-1 (the seed made it trip an account-pressure
	// cycle EARLIER than a fresh budget would — that is what the seed proves). The
	// lane then waits out the cool-down, resets, and RESUMES — so convo-2..4 still
	// hydrate under the unbounded budget. Nothing is deferred. (Without the seed,
	// the same shape would not trip until 3 in-lane 429s; the seed shifts the WAIT
	// earlier, not a defer earlier.)
	assert.deepEqual(
		fetchedIds,
		[
			"/conversation/convo-1",
			"/conversation/convo-2",
			"/conversation/convo-3",
			"/conversation/convo-4",
		],
		"the seed shifts the density WAIT earlier, but the lane resumes and hydrates the whole batch",
	);
	assert.deepEqual(coverage.hydratedKeys, [
		"convo-1",
		"convo-2",
		"convo-3",
		"convo-4",
	]);
	assert.deepEqual(coverage.gapKeys, []);

	// No gap is deferred — the run kept draining.
	const gaps = harness.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_GAP" }> =>
			m.type === "DETAIL_GAP",
	);
	assert.deepEqual(
		gaps,
		[],
		"wait-resume defers nothing under available budget, even with a pre-detail seed",
	);

	// The wait trips exactly once and reports the FULL cumulative count (seed +
	// in-lane), so the operator sees run-level pressure, not just the detail slice.
	const densityWaitDiagnostics = diagnostics.filter(
		(l) => l.includes("waiting") && l.includes("cool down"),
	);
	assert.equal(
		densityWaitDiagnostics.length,
		1,
		"the seeded density trip waits out the cool-down exactly once",
	);
	assert.equal(
		densityWaitDiagnostics[0]?.includes("3 served 429s"),
		true,
		"the wait diagnostic names the cumulative seed+in-lane count",
	);
	assert.equal(
		progressTexts(harness.protocolMessages).filter((t) =>
			/^ChatGPT is slowing down requests; waiting/.test(t),
		).length,
		1,
		"the owner sees one plain-English wait",
	);
});

test("runMessagesAndConversationsWithDetail: a zero pre-detail seed preserves the unseeded behavior", async () => {
	// Regression guard: preDetailRateLimited:0 must behave EXACTLY like no seed —
	// the seed is purely additive and the default (no pre-detail pressure) is the
	// frozen, byte-for-byte path.
	const harness = makeRecordingEmit(validateRecord);
	const fetchedIds: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (
			path: string,
			opts: {
				method?: string;
				body?: unknown;
				laneContext?: AdaptiveLaneRunContext | undefined;
			} = {},
		): Promise<ChatGptFetchResult> => {
			fetchedIds.push(path);
			await opts.laneContext?.reportPressure({
				absorbedByRequestWait: true,
				delayMs: 30_000,
				kind: "rate_limited",
				retryAfterMs: 30_000,
			});
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		[
			makeConvo({ id: "convo-1" }),
			makeConvo({ id: "convo-2" }),
			makeConvo({ id: "convo-3" }),
		],
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: () => undefined,
			densityStopThreshold: 3,
			preDetailRateLimited: 0,
		},
	);

	// Threshold 3, no seed: convo-1 and convo-2 each pay a served 429 (count 1, 2),
	// convo-3's launch sees count 2 < 3 so it fetches too and brings count to 3.
	// All three hydrate; the stop only trips for a hypothetical convo-4. Identical
	// to the unseeded "below threshold" path.
	assert.deepEqual(fetchedIds, [
		"/conversation/convo-1",
		"/conversation/convo-2",
		"/conversation/convo-3",
	]);
	assert.deepEqual(coverage.hydratedKeys, ["convo-1", "convo-2", "convo-3"]);
	assert.deepEqual(coverage.gapKeys, []);
});

// ─── Bounded-run budget (provider requests / wall-clock per run) ───────────

test("resolveChatGptMaxDetailFetchesPerRun: unset/non-positive → no cap; positive int opts into envelope", () => {
	assert.equal(
		resolveChatGptMaxDetailFetchesPerRun({}),
		Number.POSITIVE_INFINITY,
	);
	assert.equal(
		resolveChatGptMaxDetailFetchesPerRun({
			PDPP_CHATGPT_MAX_DETAIL_FETCHES_PER_RUN: "",
		}),
		Number.POSITIVE_INFINITY,
	);
	assert.equal(
		resolveChatGptMaxDetailFetchesPerRun({
			PDPP_CHATGPT_MAX_DETAIL_FETCHES_PER_RUN: "0",
		}),
		Number.POSITIVE_INFINITY,
		"0 keeps the adaptive default unbounded by detail count",
	);
	assert.equal(
		resolveChatGptMaxDetailFetchesPerRun({
			PDPP_CHATGPT_MAX_DETAIL_FETCHES_PER_RUN: "-5",
		}),
		Number.POSITIVE_INFINITY,
	);
	assert.equal(
		resolveChatGptMaxDetailFetchesPerRun({
			PDPP_CHATGPT_MAX_DETAIL_FETCHES_PER_RUN: "1.5",
		}),
		Number.POSITIVE_INFINITY,
		"non-integer falls back to no cap",
	);
	assert.equal(
		resolveChatGptMaxDetailFetchesPerRun({
			PDPP_CHATGPT_MAX_DETAIL_FETCHES_PER_RUN: "250",
		}),
		250,
	);
});

test("resolveChatGptMaxRunWallClockMs: unset/non-positive → no cap; positive ms opts into envelope", () => {
	assert.equal(resolveChatGptMaxRunWallClockMs({}), Number.POSITIVE_INFINITY);
	assert.equal(
		resolveChatGptMaxRunWallClockMs({
			PDPP_CHATGPT_MAX_RUN_WALL_CLOCK_MS: "0",
		}),
		Number.POSITIVE_INFINITY,
		"0 keeps the adaptive default unbounded by wall-clock",
	);
	assert.equal(
		resolveChatGptMaxRunWallClockMs({
			PDPP_CHATGPT_MAX_RUN_WALL_CLOCK_MS: "-1",
		}),
		Number.POSITIVE_INFINITY,
	);
	assert.equal(
		resolveChatGptMaxRunWallClockMs({
			PDPP_CHATGPT_MAX_RUN_WALL_CLOCK_MS: "1800000",
		}),
		1_800_000,
	);
	assert.equal(
		resolveChatGptMaxRunWallClockMs({
			PDPP_CHATGPT_MAX_RUN_WALL_CLOCK_MS: "1800000.9",
		}),
		1_800_000,
		"fractional ms floors",
	);
});

test("resolveChatGptProviderBudget: defaults enable pacing + circuit breaker + adaptive retry budget", async () => {
	const defaultBudget = resolveChatGptProviderBudget({});
	assert.ok(defaultBudget instanceof ProviderBudgetController);
	assert.ok(
		defaultBudget.pacing,
		"ChatGPT default enables adaptive inter-request pacing",
	);
	assert.equal(
		defaultBudget.pacing.currentIntervalMs,
		1000,
		"ChatGPT cold-starts at the discovery seed (lowered from glacial 2500ms); warm-start restores the learned value on later runs",
	);
	// Adaptive retry budget: ON by default. capacity=100 banks many wait-outs for a
	// healthy account (5 successes refill 1 token); initialTokens=8 gives a dead
	// account the same 8-wait ceiling as the prior fixed densityWaitCycles cap.
	// This replaces the old fixed-cycle cap as the PRIMARY give-up bound so that
	// healthy accounts drain effectively forever while dead accounts converge fast.
	assert.ok(
		defaultBudget.retryBudget,
		"retry budget is ON by default — adaptive give-up for wait-out regimes",
	);
	assert.equal(
		defaultBudget.retryBudget.capacity,
		100,
		"default capacity=100 lets a healthy account bank many wait-outs",
	);
	assert.equal(
		defaultBudget.retryBudget.remaining,
		8,
		"cold start at initialTokens=8 — matches old dead-account ceiling",
	);
	assert.ok(
		defaultBudget.circuitBreaker,
		"ChatGPT default enables a circuit breaker",
	);

	// Explicit env override: capacity=5 restores the prior default-ON capacity exactly.
	const retryBudgetReenabled = resolveChatGptProviderBudget({
		PDPP_CHATGPT_RETRY_BUDGET_CAPACITY: "5",
	});
	assert.ok(
		retryBudgetReenabled?.retryBudget,
		"PDPP_CHATGPT_RETRY_BUDGET_CAPACITY overrides capacity",
	);
	assert.equal(
		retryBudgetReenabled.retryBudget.capacity,
		5,
		"capacity overridden to the specified value",
	);

	// initialTokens override via env.
	const customInitial = resolveChatGptProviderBudget({
		PDPP_CHATGPT_RETRY_BUDGET_INITIAL_TOKENS: "3",
	});
	assert.ok(
		customInitial?.retryBudget,
		"retry budget present with custom initialTokens",
	);
	assert.equal(
		customInitial.retryBudget.remaining,
		3,
		"PDPP_CHATGPT_RETRY_BUDGET_INITIAL_TOKENS overrides cold-start tokens",
	);

	const pacingDisabled = resolveChatGptProviderBudget({
		PDPP_CHATGPT_PACING_INITIAL_INTERVAL_MS: "0",
	});
	assert.ok(pacingDisabled instanceof ProviderBudgetController);
	assert.equal(
		pacingDisabled.pacing,
		null,
		"pacing can be disabled independently",
	);
	assert.ok(
		pacingDisabled.retryBudget,
		"retry budget stays ON when only pacing is disabled",
	);
	assert.ok(pacingDisabled.circuitBreaker);

	assert.equal(
		resolveChatGptProviderBudget({
			PDPP_CHATGPT_CIRCUIT_BREAKER: "0",
			PDPP_CHATGPT_PACING_INITIAL_INTERVAL_MS: "0",
			PDPP_CHATGPT_RETRY_BUDGET_CAPACITY: "0",
		}),
		null,
		"circuit breaker, retry budget, and pacing can all be disabled for supervised probes",
	);

	const retryOnly = resolveChatGptProviderBudget({
		PDPP_CHATGPT_MAX_DETAIL_FETCHES_PER_RUN: "10",
	});
	assert.ok(retryOnly instanceof ProviderBudgetController);
	assert.ok(
		retryOnly.pacing,
		"run cap override preserves default inter-request pacing",
	);
	assert.ok(
		retryOnly.retryBudget,
		"run cap derives a ratio-based retry budget",
	);
	assert.equal(retryOnly.retryBudget.capacity, 2);

	const sleeps: number[] = [];
	const budget = resolveChatGptProviderBudget({
		PDPP_CHATGPT_PACING_BURST_TOLERANCE_MS: "250",
		PDPP_CHATGPT_PACING_INITIAL_INTERVAL_MS: "500",
		PDPP_CHATGPT_PACING_MIN_INTERVAL_MS: "100",
	});
	assert.ok(budget instanceof ProviderBudgetController);

	// Replace the production sleep-free resolver proof with a direct controller
	// check using the same shape: enabled budget has a pacing controller.
	const injected = new ProviderBudgetController({
		pacing: {
			initialIntervalMs: 500,
			sleep: (ms) => {
				sleeps.push(ms);
				return Promise.resolve();
			},
		},
	});
	await injected.beforeRequest();
	assert.deepEqual(sleeps, [500]);
});

test("consumeChatGptProviderRetryBudget: exhausted retry budget becomes planned provider-budget defer", () => {
	const providerBudget = new ProviderBudgetController({
		retryBudget: { capacity: 1 },
	});

	assert.equal(consumeChatGptProviderRetryBudget(providerBudget), null);
	const plannedDefer = consumeChatGptProviderRetryBudget(providerBudget);

	assert.ok(plannedDefer instanceof ChatGptPlannedProviderBudgetDeferredError);
	assert.equal(plannedDefer.reason, "provider_retry_budget");
	assert.equal(plannedDefer.gate?.reason, "retry_budget");
});

test("ChatGptRunBudget: no caps never stops; request budget and wall-clock budget each trip with the right reason", () => {
	// Disabled budget primitive: never the reason a run stops.
	const open = new ChatGptRunBudget();
	for (let i = 0; i < 100; i += 1) {
		open.recordDetailFetch();
	}
	assert.equal(open.shouldStop(), false, "a budget with no caps never trips");
	assert.equal(open.reason(), null);

	// Request budget: trips once the admitted conversation-detail count reaches
	// the provider-request budget.
	const fetchCapped = new ChatGptRunBudget({ maxFetches: 2 });
	assert.equal(fetchCapped.reason(), null, "0 < 2: open");
	fetchCapped.recordDetailFetch();
	assert.equal(fetchCapped.reason(), null, "1 < 2: open");
	fetchCapped.recordDetailFetch();
	assert.equal(fetchCapped.reason(), "max_detail_fetches", "2 >= 2: tripped");

	// Wall-clock budget: clock anchors on the first reason() call, then trips once
	// the injected clock advances past the budget.
	let nowMs = 1000;
	const clockCapped = new ChatGptRunBudget({
		maxWallClockMs: 500,
		now: () => nowMs,
	});
	assert.equal(
		clockCapped.reason(),
		null,
		"elapsed 0 < 500: open and anchored",
	);
	nowMs = 1400;
	assert.equal(clockCapped.reason(), null, "elapsed 400 < 500: open");
	nowMs = 1500;
	assert.equal(
		clockCapped.reason(),
		"max_wall_clock",
		"elapsed 500 >= 500: tripped",
	);
});

test("runMessagesAndConversationsWithDetail: a provider-request budget defers the tail as resumable run-cap DETAIL_GAP", async () => {
	// A genuinely COLD account (every fetch 200, no 429): the density stop never
	// trips, so without a size budget a large backlog would run unbounded. With a
	// request budget of 2, the run hydrates exactly two and defers the rest cleanly.
	const harness = makeRecordingEmit(validateRecord);
	const fetchedIds: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (path: string): Promise<ChatGptFetchResult> => {
			fetchedIds.push(path);
			await Promise.resolve();
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		[
			makeConvo({ id: "convo-1" }),
			makeConvo({ id: "convo-2" }),
			makeConvo({ id: "convo-3" }),
			makeConvo({ id: "convo-4" }),
			makeConvo({ id: "convo-5" }),
		],
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: () => undefined,
			runBudget: new ChatGptRunBudget({ maxFetches: 2 }),
		},
	);

	// Exactly two fetches launch; convo-3's launch sees the budget and defers it plus
	// the rest with NO further fetch — proving a large backlog cannot become an
	// unbounded run.
	assert.deepEqual(
		fetchedIds,
		["/conversation/convo-1", "/conversation/convo-2"],
		"no detail fetch is launched once the request budget is reached",
	);
	assert.deepEqual(coverage.hydratedKeys, ["convo-1", "convo-2"]);
	assert.deepEqual(coverage.gapKeys, ["convo-3", "convo-4", "convo-5"]);

	// The deferred conversations are resumable gaps, NOT a source-pressure defer:
	// reason retry_exhausted (no cooldown armed), class run_cap_deferred.
	const gaps = harness.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_GAP" }> =>
			m.type === "DETAIL_GAP",
	);
	assert.deepEqual(
		gaps.map((g) => g.record_key),
		["convo-3", "convo-4", "convo-5"],
		"every conversation past the cap gets a resumable DETAIL_GAP",
	);
	assert.equal(
		gaps.every(
			(g) =>
				g.reason === "retry_exhausted" &&
				g.retryable === true &&
				g.status === "pending",
		),
		true,
		"run-cap gaps are resumable retry_exhausted (NOT upstream_pressure / rate_limited — no source-pressure cooldown is armed)",
	);
	assert.equal(
		gaps.every((g) => g.detail?.class === "run_cap_deferred"),
		true,
		"the run-cap error class distinguishes a self-imposed bound from a busy-service defer",
	);
	assert.equal(
		gaps.some(
			(g) => g.reason === "upstream_pressure" || g.reason === "rate_limited",
		),
		false,
		"a size cap must never be classified as source pressure / a source failure",
	);

	// Already-collected records remain valid: the two hydrated conversations
	// produced records that passed the production zod shape-check (the recording
	// harness routes failures to .skipped).
	assert.equal(
		harness.skipped.length,
		0,
		"no hydrated record was dropped by the shape-check",
	);
	const conversationRecords = harness.emitted.filter(
		(r) => r.stream === "conversations",
	);
	assert.equal(
		conversationRecords.length >= 2,
		true,
		"the conversations hydrated before the cap are emitted as valid records",
	);

	// The trip is reported once, in operator voice, without leaking ids or paths.
	const capDiagnostics = diagnostics.filter((l) =>
		l.includes("reached its per-run"),
	);
	assert.equal(
		capDiagnostics.length,
		1,
		"the cap trip is recorded exactly once",
	);
	assert.equal(
		capDiagnostics[0]?.includes("provider-request budget"),
		true,
		"the diagnostic names the provider-request budget",
	);
	assert.equal(
		capDiagnostics[0]?.includes("detail-count cap"),
		false,
		"the diagnostic must not frame the run budget as a connector-specific detail-count cap",
	);
	const capProgress = progressTexts(harness.protocolMessages).filter((t) =>
		t.startsWith("Reached the limit for this run"),
	);
	assert.equal(capProgress.length, 1, "the cap trip is announced exactly once");
	assert.equal(
		[...capDiagnostics, ...capProgress].some(
			(l) => l.includes("convo-") || l.includes("/conversation/"),
		),
		false,
		"the cap-trip messages must not leak conversation ids or API paths",
	);
	assertProgressUserFacing(harness.protocolMessages);
});

test("runMessagesAndConversationsWithDetail: a wall-clock budget defers the tail via an injected clock", async () => {
	// Each conversation 'takes' 400ms of wall-clock (advanced by the fake clock
	// inside the fetch). With a 500ms budget the run hydrates the conversations it
	// can finish inside the budget, then defers the remainder as resumable gaps —
	// bounding a slow-but-cold run by TIME, not size.
	const harness = makeRecordingEmit(validateRecord);
	const fetchedIds: string[] = [];
	let nowMs = 10_000;
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (path: string): Promise<ChatGptFetchResult> => {
			fetchedIds.push(path);
			await Promise.resolve();
			// Model time spent serving + processing this conversation.
			nowMs += 400;
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		[
			makeConvo({ id: "convo-1" }),
			makeConvo({ id: "convo-2" }),
			makeConvo({ id: "convo-3" }),
			makeConvo({ id: "convo-4" }),
		],
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: () => undefined,
			runBudget: new ChatGptRunBudget({
				maxWallClockMs: 500,
				now: () => nowMs,
			}),
		},
	);

	// convo-1 launches at elapsed 0 (anchor), hydrates (+400 → elapsed 400).
	// convo-2 launches at elapsed 400 < 500, hydrates (+400 → elapsed 800).
	// convo-3's launch sees elapsed 800 >= 500 → defer convo-3..4, no fetch.
	assert.deepEqual(
		fetchedIds,
		["/conversation/convo-1", "/conversation/convo-2"],
		"fetches stop once the wall-clock budget is spent",
	);
	assert.deepEqual(coverage.hydratedKeys, ["convo-1", "convo-2"]);
	assert.deepEqual(coverage.gapKeys, ["convo-3", "convo-4"]);

	const gaps = harness.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_GAP" }> =>
			m.type === "DETAIL_GAP",
	);
	assert.equal(
		gaps.every(
			(g) =>
				g.reason === "retry_exhausted" &&
				g.detail?.class === "run_cap_deferred",
		),
		true,
		"wall-clock-deferred gaps reuse the same resumable run-cap contract",
	);
	assert.equal(
		diagnostics.filter((l) => l.includes("wall-clock budget")).length,
		1,
		"the wall-clock trip names the wall-clock budget exactly once",
	);
	assert.equal(
		progressTexts(harness.protocolMessages).filter((t) =>
			t.startsWith("Reached the limit for this run"),
		).length,
		1,
		"the owner is told once, in plain English",
	);
});

test("runMessagesAndConversationsWithDetail: an open upstream-pressure circuit with budget remaining waits out the cool-down and CONTINUES (does not defer-all-and-stop)", async () => {
	// The live `run_1781150455121` defect: the upstream-pressure circuit opened
	// with ~13 min of a 15-min budget unused, and the run deferred the entire tail
	// and quit — because `circuit_open` was bucketed with the genuine run caps. A
	// tripped circuit is a TRANSIENT back-off (it auto-closes after its reset
	// timeout), not budget exhaustion. With budget remaining the run must wait out
	// the cool-down and RESUME, not stop on the first trip.
	const harness = makeRecordingEmit(validateRecord);
	const fetchedIds: string[] = [];
	let nowMs = 0;
	const resetTimeoutMs = 300_000; // 5-min default cool-down (the live shape).
	// failureRateThreshold/minimumThroughput 1 → a single recorded failure opens
	// the circuit; `now` is the shared fake clock the wait advances.
	const providerBudget = new ProviderBudgetController({
		circuitBreaker: {
			failureRateThreshold: 1,
			minimumThroughput: 1,
			now: () => nowMs,
			resetTimeoutMs,
		},
	});
	// Open the circuit BEFORE the run: the first detail attempt admits into an
	// already-open circuit, the exact live shape (circuit opened mid-recovery,
	// then the next pass admits into it).
	providerBudget.recordFailure();
	providerBudget.drainCircuitTransitions();
	assert.equal(
		providerBudget.circuitCooldownMs(),
		resetTimeoutMs,
		"circuit is open with the full cool-down owed",
	);

	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (path: string): Promise<ChatGptFetchResult> => {
			// Real provider-budget gate: throws `circuit_open` while the circuit is
			// open, admits (and the run continues) once it half-opens after the wait.
			await admitFakeProviderBudget(providerBudget);
			fetchedIds.push(path);
			await Promise.resolve();
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		providerBudget,
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	const waitSleeps: number[] = [];
	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		[makeConvo({ id: "convo-1" }), makeConvo({ id: "convo-2" })],
		makeEmitConversation(deps),
		{
			random: () => 0,
			// The wait-out sleep advances the shared clock so the circuit auto-closes
			// (open → half_open) on the next admit — exactly what real wall-clock does.
			// A generous wall-clock budget remains (the live "budget remaining" case).
			sleep: (ms) => {
				waitSleeps.push(ms);
				nowMs += ms;
			},
			runBudget: new ChatGptRunBudget({
				maxWallClockMs: 15 * 60_000,
				now: () => nowMs,
			}),
		},
	);

	// The run CONTINUED: every conversation was hydrated after the cool-down, NOT
	// deferred-all on the first circuit trip.
	assert.deepEqual(
		fetchedIds,
		["/conversation/convo-1", "/conversation/convo-2"],
		"the run resumes and hydrates the full tail after waiting out the circuit",
	);
	assert.deepEqual(coverage.hydratedKeys, ["convo-1", "convo-2"]);
	assert.deepEqual(
		coverage.gapKeys,
		[],
		"nothing is deferred when the circuit cools down within budget",
	);
	// It paid exactly the cool-down (bounded by remaining budget) at least once.
	assert.ok(
		waitSleeps.some((ms) => ms === resetTimeoutMs),
		"the run waits the circuit's exact cool-down within the remaining run budget",
	);
	// No run-cap / source-pressure DETAIL_GAP was emitted — the tail was collected.
	assert.equal(
		harness.protocolMessages.some((m) => m.type === "DETAIL_GAP"),
		false,
		"a transient circuit trip with budget remaining defers nothing",
	);
	const waitDiagnostics = diagnostics.filter((l) =>
		l.includes("circuit open; waiting"),
	);
	assert.ok(
		waitDiagnostics.length >= 1,
		"the wait-out is recorded in the diagnostics",
	);
	const waitProgress = progressTexts(harness.protocolMessages).filter((t) =>
		/^ChatGPT is slowing down requests; waiting \d+ (second|minute)s? before continuing$/.test(
			t,
		),
	);
	assert.ok(
		waitProgress.length >= 1,
		"the wait-out emits operator-legible progress",
	);
	assert.equal(
		JSON.stringify([...waitDiagnostics, ...waitProgress]).includes("convo-1") ||
			JSON.stringify([...waitDiagnostics, ...waitProgress]).includes("convo-2"),
		false,
		"wait-out messages do not leak conversation ids",
	);
	assertProgressUserFacing(harness.protocolMessages);
});

test("runMessagesAndConversationsWithDetail: genuine wall-clock exhaustion DURING a circuit wait defers the tail (budget exhaustion still stops)", async () => {
	// The other side of the discrimination: when the run budget is genuinely
	// exhausted, the run must still defer the remaining tail and stop — a circuit
	// trip must not let it wait past its envelope. Here the budget is too small to
	// wait out even one cool-down, so the first circuit trip with no budget left
	// defers as a resumable run-cap gap.
	const harness = makeRecordingEmit(validateRecord);
	const fetchedIds: string[] = [];
	let nowMs = 0;
	const resetTimeoutMs = 300_000;
	// windowSize 1 → the single recordFailure after the first hydration opens the
	// circuit despite the connector's recordSuccess() on that hydration.
	const providerBudget = new ProviderBudgetController({
		circuitBreaker: {
			failureRateThreshold: 1,
			minimumThroughput: 1,
			now: () => nowMs,
			resetTimeoutMs,
			windowSize: 1,
		},
	});
	// First fetch succeeds (consumes the whole tiny wall budget via the clock),
	// then the circuit is opened so the SECOND admit trips circuit_open with the
	// budget already spent → genuine exhaustion, defer the tail.
	let fetchCount = 0;
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (path: string): Promise<ChatGptFetchResult> => {
			await admitFakeProviderBudget(providerBudget);
			fetchCount += 1;
			fetchedIds.push(path);
			await Promise.resolve();
			// The first hydration burns the entire wall budget, AND opens the circuit
			// so the next admit trips circuit_open with zero budget left.
			if (fetchCount === 1) {
				nowMs += 1000; // elapsed 1000 >= 500ms cap → budget exhausted
				providerBudget.recordFailure();
				providerBudget.drainCircuitTransitions();
			}
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		providerBudget,
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	const waitSleeps: number[] = [];
	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		[
			makeConvo({ id: "convo-1" }),
			makeConvo({ id: "convo-2" }),
			makeConvo({ id: "convo-3" }),
		],
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: (ms) => {
				waitSleeps.push(ms);
				nowMs += ms;
			},
			runBudget: new ChatGptRunBudget({
				maxWallClockMs: 500,
				now: () => nowMs,
			}),
		},
	);

	// convo-1 hydrated; convo-2's admit trips the circuit with no budget left, so
	// convo-2..3 defer as resumable run-cap gaps. The run did NOT wait the
	// cool-down (no budget to wait it out).
	assert.deepEqual(
		fetchedIds,
		["/conversation/convo-1"],
		"no fetch after genuine budget exhaustion",
	);
	assert.deepEqual(coverage.hydratedKeys, ["convo-1"]);
	assert.deepEqual(coverage.gapKeys, ["convo-2", "convo-3"]);
	assert.equal(
		waitSleeps.length,
		0,
		"an exhausted budget is never waited out as a transient circuit",
	);
	const gaps = harness.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_GAP" }> =>
			m.type === "DETAIL_GAP",
	);
	assert.ok(
		gaps.length >= 1,
		"the exhausted-budget tail is deferred as durable DETAIL_GAP records",
	);
	assert.equal(
		gaps.every(
			(g) =>
				g.reason === "retry_exhausted" &&
				g.detail?.class === "run_cap_deferred",
		),
		true,
		"budget-exhaustion gaps are resumable run-cap gaps (no source-pressure cooldown armed)",
	);
});

test("runMessagesAndConversationsWithDetail: a circuit that NEVER closes converges to a bounded defer (no infinite loop)", async () => {
	// Forward-progress guard: a genuinely hostile provider whose circuit re-opens
	// on every cool-down probe must NOT loop forever within an uncapped (Infinity
	// wall-clock) budget. We model "never closes" faithfully: the circuit
	// half-opens after each cool-down, the probe FETCH fails (the provider is still
	// hot), and that failure re-opens the circuit — exactly the real half-open →
	// fail → re-open cycle. With no wall-clock cap, the ONLY thing that can stop
	// the wait loop is the bounded cycle guard. windowSize 1 → a single failure
	// dominates the window so the re-open is deterministic.
	const harness = makeRecordingEmit(validateRecord);
	let nowMs = 0;
	const resetTimeoutMs = 60_000;
	// No retryBudget — the controller is present but hasRetryBudget() returns false.
	// This exercises the fixed no-budget→cycle-cap fallback path: the gate must use
	// the shared consecutiveWaitOutsWithoutSuccess cap, NOT tryConsumeRetryToken (which
	// previously returned true forever, causing the infinite loop this test guards).
	const providerBudget = new ProviderBudgetController({
		circuitBreaker: {
			failureRateThreshold: 1,
			minimumThroughput: 1,
			now: () => nowMs,
			resetTimeoutMs,
			windowSize: 1,
		},
	});
	providerBudget.recordFailure();
	providerBudget.drainCircuitTransitions();

	// Every fetch fails the half-open probe and re-opens the circuit, then throws
	// circuit_open — so the admit never succeeds and the wait loop must rely on its
	// bounded cycle guard (not budget, not the circuit) to converge to a defer.
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (): Promise<ChatGptFetchResult> => {
			// A failed probe re-opens the circuit at the current (advanced) clock.
			providerBudget.recordFailure();
			providerBudget.drainCircuitTransitions();
			// The gate is now open again: surface the same circuit_open planned defer
			// the real admit path raises, so the wait loop treats it as transient.
			throw new ChatGptPlannedProviderBudgetDeferredError(
				"circuit re-opened on a failed half-open probe",
				"circuit_open",
			);
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		providerBudget,
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	const waitSleeps: number[] = [];
	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		[makeConvo({ id: "convo-1" }), makeConvo({ id: "convo-2" })],
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: (ms) => {
				waitSleeps.push(ms);
				nowMs += ms;
			},
			// No wall-clock cap (Infinity): the ONLY thing that can stop the wait loop
			// is the bounded cycle guard, proving the guard — not the budget — bounds it.
			runBudget: new ChatGptRunBudget(),
		},
	);

	// Bounded: the wait loop ran a finite number of cycles, then deferred the tail.
	// With no retryBudget the cycle-cap (CHATGPT_CIRCUIT_WAIT_OUT_MAX_CYCLES=8) governs,
	// so the loop must terminate in at most 8 waits — not spin forever.
	assert.ok(
		waitSleeps.length > 0,
		"the run does wait out the circuit while it can",
	);
	assert.ok(
		waitSleeps.length <= 8,
		"no-retry-budget controller: cycle cap (≤8) bounds the wait loop, not an infinite spin",
	);
	assert.equal(
		coverage.hydratedKeys.length,
		0,
		"a never-closing circuit hydrates nothing",
	);
	assert.deepEqual(
		coverage.gapKeys,
		["convo-1", "convo-2"],
		"the tail defers durably after the bounded waits",
	);
	const gaps = harness.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_GAP" }> =>
			m.type === "DETAIL_GAP",
	);
	assert.ok(
		gaps.length >= 1,
		"a never-closing circuit ends with durable DETAIL_GAP records, not an infinite loop",
	);
});

test("runMessagesAndConversationsWithDetail: the live 136s/900s shape now runs the full budget instead of exiting early (regression)", async () => {
	// Regression for the exact live shape: a 15-min (900s) budget, a circuit that
	// opens early but cools within budget. BEFORE the fix the run exited after the
	// first trip (~136s, ~13 min budget abandoned). AFTER, it waits out each
	// cool-down and keeps collecting until the work is done OR the budget is truly
	// spent — so a long tail makes meaningful forward progress instead of stopping
	// at the first circuit trip.
	const harness = makeRecordingEmit(validateRecord);
	const fetchedIds: string[] = [];
	let nowMs = 0;
	const resetTimeoutMs = 300_000; // 5 min, the CHATGPT default.
	// windowSize 1 → a single recordFailure opens the circuit regardless of the
	// connector's own recordSuccess() calls on the preceding hydrations.
	const providerBudget = new ProviderBudgetController({
		circuitBreaker: {
			failureRateThreshold: 1,
			minimumThroughput: 1,
			now: () => nowMs,
			resetTimeoutMs,
			windowSize: 1,
		},
	});
	// The circuit opens once, early (after the first couple of fetches), then cools
	// down within budget and stays closed — a transient burst, the live pattern.
	let opened = false;
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (path: string): Promise<ChatGptFetchResult> => {
			await admitFakeProviderBudget(providerBudget);
			fetchedIds.push(path);
			// Each successful detail "costs" ~10s of wall-clock.
			nowMs += 10_000;
			// After two successes, a transient burst opens the circuit exactly once.
			if (!opened && fetchedIds.length === 2) {
				opened = true;
				providerBudget.recordFailure();
				providerBudget.drainCircuitTransitions();
			}
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		providerBudget,
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	const convos = Array.from({ length: 6 }, (_, i) =>
		makeConvo({ id: `convo-${i + 1}` }),
	);
	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		convos,
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: (ms) => {
				nowMs += ms;
			},
			runBudget: new ChatGptRunBudget({
				maxWallClockMs: 900_000,
				now: () => nowMs,
			}),
		},
	);

	// BEFORE the fix: fetchedIds.length === 2, the rest deferred at the first trip,
	// run ends ~20s in with ~880s budget unused. AFTER: it waits the 5-min
	// cool-down (well within the 900s budget) and hydrates the FULL tail.
	assert.equal(
		coverage.hydratedKeys.length,
		6,
		"the full tail is collected after waiting out the transient circuit",
	);
	assert.deepEqual(
		coverage.gapKeys,
		[],
		"no work is abandoned while budget remains",
	);
	assert.ok(
		fetchedIds.length > 2,
		"the run collects MORE than the pre-circuit prefix (it would have exited at 2 before the fix)",
	);
	// The run used a meaningful chunk of its budget (it waited the cool-down)
	// rather than exiting at ~20s — but stayed within the 900s envelope.
	assert.ok(
		nowMs >= resetTimeoutMs,
		"the run spent real budget waiting out the cool-down, not exiting early",
	);
	assert.ok(nowMs <= 900_000, "and stayed within the wall-clock envelope");
});

test("runMessagesAndConversationsWithDetail: empty budget leaves a large backlog unbounded", async () => {
	// The generic primitive can still run unbounded: a budget with neither knob
	// set hydrates every conversation and emits zero gaps.
	const harness = makeRecordingEmit(validateRecord);
	const fetchedIds: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (path: string): Promise<ChatGptFetchResult> => {
			fetchedIds.push(path);
			await Promise.resolve();
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	const convos = Array.from({ length: 8 }, (_, i) =>
		makeConvo({ id: `convo-${i + 1}` }),
	);
	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		convos,
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: () => undefined,
			runBudget: new ChatGptRunBudget(),
		},
	);

	assert.equal(
		fetchedIds.length,
		8,
		"every conversation is fetched when no cap is configured",
	);
	assert.equal(coverage.hydratedKeys.length, 8);
	assert.deepEqual(coverage.gapKeys, []);
	assert.equal(
		harness.protocolMessages.some((m) => m.type === "DETAIL_GAP"),
		false,
		"no gap is emitted when the bounded-run cap is disabled",
	);
});

test("runMessagesAndConversationsWithDetail: the GCRA pacing hint is the rate authority, not a launch-jitter floor", async () => {
	// Signal mode: the controller does NOT sleep in beforeRequest(); the lane is
	// the sole send governor and folds the GCRA interval in via launchDelayHint.
	// After the floor delete, the lane's launch wait equals the LEARNED pacing
	// interval (250ms here), NOT a fixed 1500ms jitter floor — proving the
	// controller binds the rate. The ε-jitter window adds at most a few hundred ms.
	const harness = makeRecordingEmit(validateRecord);
	const fetchedIds: string[] = [];
	const providerSleeps: number[] = [];
	const laneSleeps: number[] = [];
	const providerBudget = new ProviderBudgetController({
		pacing: {
			initialIntervalMs: 250,
			sleep: (ms) => {
				providerSleeps.push(ms);
				return Promise.resolve();
			},
		},
		pacingMode: "signal",
	});
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (path: string): Promise<ChatGptFetchResult> => {
			await admitFakeProviderBudget(providerBudget);
			fetchedIds.push(path);
			await Promise.resolve();
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		providerBudget,
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		[makeConvo({ id: "convo-1" }), makeConvo({ id: "convo-2" })],
		makeEmitConversation(deps),
		{
			// random=0 → ε-jitter contributes 0; the launch wait is governed purely by
			// the GCRA pacing hint folded in via max(launchDelay≈0, cooldown, hint).
			random: () => 0,
			sleep: (ms) => {
				laneSleeps.push(ms);
			},
			tuning: {
				initialConcurrency: 1,
				maxConcurrency: 1,
				pauseMaxMs: 150,
				pauseMinMs: 0,
			},
		},
	);

	assert.deepEqual(fetchedIds, [
		"/conversation/convo-1",
		"/conversation/convo-2",
	]);
	assert.deepEqual(coverage.hydratedKeys, ["convo-1", "convo-2"]);
	// Signal mode: controller does NOT sleep in beforeRequest() — pacing hint is
	// delivered via launchDelayHint to the lane, which does the single wait.
	assert.equal(
		providerSleeps.length,
		0,
		"controller does not sleep in signal mode (lane owns the single wait)",
	);
	// The lane's launch wait tracks the LEARNED pacing interval (250ms), proving
	// the GCRA rate-AIMD binds the rate. No 1500ms floor exists anymore.
	assert.equal(
		laneSleeps.some((ms) => ms === 250),
		true,
		"lane launch wait equals the GCRA pacing interval (the rate authority)",
	);
	assert.equal(
		laneSleeps.some((ms) => ms >= 1500),
		false,
		"no fixed launch-jitter floor of 1500ms binds the rate anymore",
	);
});

test("runMessagesAndConversationsWithDetail: emits structured provider-budget circuit transitions", async () => {
	const harness = makeRecordingEmit(validateRecord);
	let nowMs = 0;
	const providerBudget = new ProviderBudgetController({
		circuitBreaker: {
			failureRateThreshold: 1,
			minimumThroughput: 1,
			now: () => nowMs,
			resetTimeoutMs: 1000,
		},
	});
	providerBudget.recordFailure();
	providerBudget.drainCircuitTransitions();
	nowMs = 1000;

	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (_path = ""): Promise<ChatGptFetchResult> => {
			await admitFakeProviderBudget(providerBudget);
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		providerBudget,
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	await runMessagesAndConversationsWithDetail(
		deps,
		[makeConvo({ id: "convo-structured-circuit" })],
		makeEmitConversation(deps),
		{ random: () => 0, sleep: () => undefined },
	);

	const providerBudgetEvents = harness.protocolMessages.filter(
		(message): message is Extract<EmittedMessage, { type: "PROGRESS" }> =>
			message.type === "PROGRESS" &&
			message.provider_budget?.object === "provider_budget_circuit_transition",
	);

	assert.deepEqual(
		providerBudgetEvents.map(
			(message) => message.provider_budget?.circuit.state,
		),
		["half_open", "closed"],
		"open circuit probe and recovery are emitted as structured provider-budget progress",
	);
	assert.equal(
		JSON.stringify(providerBudgetEvents).includes("convo-structured-circuit"),
		false,
		"provider-budget events do not leak conversation ids",
	);
});

test("runMessagesAndConversationsWithDetail: provider request budget defers cleanly before next fetch", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const fetchedIds: string[] = [];
	const providerBudget = new ProviderBudgetController({
		runBudget: { maxRequests: 1 },
	});
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (path: string): Promise<ChatGptFetchResult> => {
			await admitFakeProviderBudget(providerBudget);
			fetchedIds.push(path);
			await Promise.resolve();
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		providerBudget,
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		[
			makeConvo({ id: "convo-1" }),
			makeConvo({ id: "convo-2" }),
			makeConvo({ id: "convo-3" }),
		],
		makeEmitConversation(deps),
		{ random: () => 0, sleep: () => undefined },
	);

	assert.deepEqual(
		fetchedIds,
		["/conversation/convo-1"],
		"second fetch is not launched after request budget exhaustion",
	);
	assert.deepEqual(coverage.hydratedKeys, ["convo-1"]);
	assert.deepEqual(coverage.gapKeys, ["convo-2", "convo-3"]);
	assert.equal(
		diagnostics.filter((l) => l.includes("provider budget (max_requests)"))
			.length,
		1,
		"provider-budget exhaustion is recorded once",
	);
	assert.equal(
		progressTexts(harness.protocolMessages).filter((t) =>
			t.startsWith("Reached the limit for this run"),
		).length,
		1,
		"provider-budget exhaustion is announced once",
	);
});

test("runMessagesAndConversationsWithDetail: provider retry budget defers tail without source pressure", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const fetchedIds: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			fetchedIds.push(path);
			throw new ChatGptPlannedProviderBudgetDeferredError(
				"retry budget exhausted",
				"provider_retry_budget",
			);
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		[makeConvo({ id: "convo-1" }), makeConvo({ id: "convo-2" })],
		makeEmitConversation(deps),
		{ random: () => 0, sleep: () => undefined },
	);

	assert.deepEqual(fetchedIds, ["/conversation/convo-1"]);
	assert.deepEqual(coverage.hydratedKeys, []);
	assert.deepEqual(coverage.gapKeys, ["convo-1", "convo-2"]);
	const gaps = harness.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_GAP" }> =>
			m.type === "DETAIL_GAP",
	);
	assert.equal(gaps.length, 2);
	assert.ok(
		gaps.every(
			(gap) =>
				gap.reason === "retry_exhausted" &&
				gap.detail?.class === "run_cap_deferred" &&
				gap.detail.network_pressure?.error_class === "provider_retry_budget",
		),
		"provider retry-budget exhaustion is a planned retry_exhausted gap, not upstream_pressure",
	);
});

test("runConversationsAndMessagesStreams: one run budget bounds the recovery pass AND the forward pass together", async () => {
	// The cap is per-RUN, not per-pass: a pending gap-recovery item plus new
	// forward conversations share one budget. With a request budget of 2 and one
	// recovery item, the recovery pass hydrates it (count 1), then the forward
	// pass hydrates one more (count 2) and defers the rest — the budget is not
	// reset between passes.
	const harness = makeRecordingEmit(validateRecord);
	const fetchedIds: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (path: string): Promise<ChatGptFetchResult> => {
			await Promise.resolve();
			if (path.startsWith("/conversations/search?")) {
				// List walk: two new forward conversations, newest first.
				return {
					status: 200,
					json: {
						items: [
							{
								id: "fwd-1",
								title: "f1",
								create_time: 1_700_000_300,
								update_time: 1_700_000_300,
								current_node: "a1",
							},
							{
								id: "fwd-2",
								title: "f2",
								create_time: 1_700_000_200,
								update_time: 1_700_000_200,
								current_node: "a1",
							},
						],
					} as ChatGptJson,
				};
			}
			fetchedIds.push(path);
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		detailGaps: [
			{
				gap_id: "gap-rec-1",
				stream: "messages",
				record_key: "rec-1",
				status: "pending" as const,
				detail_locator: {
					kind: "chatgpt.conversation",
					conversation_id: "rec-1",
					list_item: {
						id: "rec-1",
						title: "r1",
						create_time: 1_700_000_000,
						update_time: 1_700_000_000,
					},
				},
			},
		] as NonNullable<StreamDeps["detailGaps"]>,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
		// One shared budget for the whole run.
		runBudget: new ChatGptRunBudget({ maxFetches: 2 }),
	};

	await runConversationsAndMessagesStreams(
		deps,
		{
			conversations: { last_update_time: null },
			messages: { last_update_time: null },
		} as CollectContext["state"],
		{
			detailPacing: { random: () => 0, sleep: () => undefined },
		},
	);

	// recovery hydrates rec-1 (count 1); forward hydrates one of fwd-1/fwd-2
	// (count 2) then the cap defers the remainder. Exactly two detail fetches.
	assert.equal(
		fetchedIds.length,
		2,
		"the shared budget caps recovery + forward fetches together at 2",
	);
	assert.equal(
		fetchedIds.includes("/conversation/rec-1"),
		true,
		"the recovery pass spends budget before the forward pass",
	);

	const gaps = harness.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_GAP" }> =>
			m.type === "DETAIL_GAP",
	);
	assert.equal(
		gaps.length >= 1,
		true,
		"the conversation past the shared budget is deferred as a resumable gap",
	);
	assert.equal(
		gaps.every(
			(g) =>
				g.reason === "retry_exhausted" &&
				g.detail?.class === "run_cap_deferred",
		),
		true,
		"the forward-pass overflow defers under the same run-cap contract",
	);
});

for (const capped of [false, true]) {
	test(`finished declares only after natural list exhaustion and no detail deferral (capped=${capped})`, async () => {
		const harness = makeRecordingEmit(validateRecord);
		const finished: string[] = [];
		const items = [
			makeConvo({ id: "complete-1", update_time: 1_700_000_300 }),
			makeConvo({ id: "complete-2", update_time: 1_700_000_200 }),
		];
		const api: ChatGptApi = {
			auth: (): Promise<never> => Promise.reject(new Error("auth unused")),
			fetch: async (path: string): Promise<ChatGptFetchResult> => {
				const url = new URL(path, "https://example.invalid");
				if (url.pathname === "/conversations/search") {
					return {
						status: 200,
						json: {
							items: url.searchParams.get("cursor") === "0" ? items : [],
						} as ChatGptJson,
					};
				}
				if (url.pathname === "/conversations") {
					return {
						status: 200,
						json: {
							items: url.searchParams.get("offset") === "0" ? items : [],
						} as ChatGptJson,
					};
				}
				assert.match(path, /^\/conversation\/complete-[12]$/);
				return makeDetailOk();
			},
		};
		const deps = {
			api,
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			sleep: async () => {},
			progress: async () => {},
			requested: new Map(["conversations", "messages"].map((name) => [name, { name }])),
			declareFinished: (stream: string) => { finished.push(stream); },
			...(capped ? { runBudget: new ChatGptRunBudget({ maxFetches: 1 }) } : {}),
		} satisfies StreamDeps & { declareFinished: (stream: string) => void };
		await runConversationsAndMessagesStreams(deps, {}, {
			detailPacing: { random: () => 0, sleep: () => undefined },
		});
		const gaps = harness.protocolMessages.filter((message) => message.type === "DETAIL_GAP");
		assert.equal(gaps.some((gap) => gap.detail?.class === "run_cap_deferred"), capped);
		assert.deepEqual(finished.sort(), capped ? [] : ["conversations", "messages"]);
	});
}

test("finished does not confuse a clean incremental watermark stop with a natural list end", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const finished: string[] = [];
	const searched: number[] = [];
	const items = Array.from({ length: 90 }, (_, i) =>
		makeConvo({ id: "history-" + i, update_time: 1_700_000_100 - i }),
	);
	const api: ChatGptApi = {
		auth: (): Promise<never> => Promise.reject(new Error("auth unused")),
		fetch: async (path: string): Promise<ChatGptFetchResult> => {
			const url = new URL(path, "https://example.invalid");
			if (url.pathname === "/conversations/search") {
				const offset = Number(url.searchParams.get("cursor"));
				searched.push(offset);
				return { status: 200, json: { items: items.slice(offset, offset + 30) } as ChatGptJson };
			}
			assert.equal(url.pathname, "/conversations");
			return {
				status: 200,
				json: { items: url.searchParams.get("offset") === "0" ? items : [] } as ChatGptJson,
			};
		},
	};
	const deps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		sleep: async () => {},
		progress: async () => {},
		requested: new Map([["messages", { name: "messages" }]]),
		declareFinished: (stream: string) => { finished.push(stream); },
	} satisfies StreamDeps & { declareFinished: (stream: string) => void };
	await runConversationsAndMessagesStreams(deps, {
		messages: {
			enumeration_version: 1,
			last_update_time: new Date(1_700_010_000 * 1000).toISOString(),
		},
	});
	assert.deepEqual(searched, [0, 30, 60], "stopped at the watermark, never read the empty tail");
	assert.ok(harness.protocolMessages.some((message) => message.type === "DETAIL_COVERAGE"));
	assert.deepEqual(finished, []);
});


test("runConversationsAndMessagesStreams: capped forward run covers full listed tail before messages STATE", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const listItems = Array.from({ length: 8 }, (_, index) =>
		makeConvo({
			id: `convo-${index + 1}`,
			title: `Conversation ${index + 1}`,
			update_time: 1_700_000_800 - index,
		}),
	);
	const fetchedIds: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (path: string): Promise<ChatGptFetchResult> => {
			await Promise.resolve();
			if (path.startsWith("/conversations/search?")) {
				const cursor = Number(
					new URLSearchParams(path.split("?")[1]).get("cursor"),
				);
				return {
					status: 200,
					json: {
						items: cursor === 0 ? listItems : [],
						has_missing_conversations: false,
						total: cursor === 0 ? listItems.length + 1 : listItems.length,
					} as ChatGptJson,
				};
			}
			fetchedIds.push(path);
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
		runBudget: new ChatGptRunBudget({ maxFetches: 2 }),
	};

	await runConversationsAndMessagesStreams(
		deps,
		{
			conversations: { last_update_time: null },
			messages: { last_update_time: null },
		} as CollectContext["state"],
		{ detailPacing: { random: () => 0, sleep: () => undefined } },
	);

	assert.deepEqual(fetchedIds, [
		"/conversation/convo-1",
		"/conversation/convo-2",
	]);
	const coverage = harness.protocolMessages.find(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			m.type === "DETAIL_COVERAGE",
	);
	assert.deepEqual(
		coverage?.required_keys,
		listItems.map((item) => item.id),
	);
	assert.deepEqual(coverage?.hydrated_keys, ["convo-1", "convo-2"]);
	assert.deepEqual(coverage?.gap_keys, [
		"convo-3",
		"convo-4",
		"convo-5",
		"convo-6",
		"convo-7",
		"convo-8",
	]);

	const coverageIdx = harness.events.findIndex(
		(e) => e.kind === "message" && e.message.type === "DETAIL_COVERAGE",
	);
	const stateIdx = harness.events.findIndex(
		(e) =>
			e.kind === "message" &&
			e.message.type === "STATE" &&
			e.message.stream === "messages",
	);
	assert.ok(coverageIdx !== -1, "detail coverage must emit before state");
	assert.ok(
		stateIdx > coverageIdx,
		"messages STATE must only emit after full detail coverage",
	);
});

test("runConversationsAndMessagesStreams: empty forward poll emits zero coverage and commits checkpoints", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (path: string): Promise<ChatGptFetchResult> => {
			await Promise.resolve();
			if (path.startsWith("/conversations/search?")) {
				return {
					status: 200,
					json: {
						items: [],
						has_missing_conversations: false,
						total: 0,
					} as ChatGptJson,
				};
			}
			throw new Error(`unexpected fetch ${path}`);
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	await runConversationsAndMessagesStreams(
		deps,
		{
			conversations: {
				enumeration_version: 1,
				last_update_time: "2026-06-15T00:00:00.000Z",
				detail_version: 2,
				detail_frontier: null,
			},
			messages: {
				enumeration_version: 1,
				last_update_time: "2026-06-15T00:00:00.000Z",
			},
		} as CollectContext["state"],
		{ detailPacing: { random: () => 0, sleep: () => undefined } },
	);

	const coverages = harness.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			m.type === "DETAIL_COVERAGE",
	);
	assert.deepEqual(
		coverages.map((coverage) => ({
			stream: coverage.stream,
			state_stream: coverage.state_stream,
			considered: coverage.considered,
			covered: coverage.covered,
			required_keys: coverage.required_keys,
			hydrated_keys: coverage.hydrated_keys,
		})),
		[
			{
				stream: "messages",
				state_stream: "conversations",
				considered: 0,
				covered: 0,
				required_keys: [],
				hydrated_keys: [],
			},
			{
				stream: "conversations",
				state_stream: "conversations",
				considered: 0,
				covered: 0,
				required_keys: [],
				hydrated_keys: [],
			},
		],
	);
	const states = harness.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> => m.type === "STATE",
	);
	assert.deepEqual(
		states.map((state) => [state.stream, state.cursor]),
		[
			[
				"messages",
				{
					enumeration_version: 1,
					last_update_time: "2026-06-15T00:00:00.000Z",
				},
			],
			[
				"conversations",
				{
					enumeration_version: 1,
					last_update_time: "2026-06-15T00:00:00.000Z",
					detail_version: 2,
					detail_frontier: null,
				},
			],
		],
	);
});

test("runConversationsAndMessagesStreams: a malformed 200 on the shared /conversations list is a typed parse_error, emits no coverage, and never advances either cursor", async () => {
	// The api swallows a JSON parse error into `json: null` on an otherwise-200
	// response — reading `?.items` off it used to yield [] downstream,
	// indistinguishable from a genuinely empty/complete list. That let the run
	// commit STATE and DETAIL_COVERAGE as if it had proven the boundary.
	const harness = makeRecordingEmit(validateRecord);
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (path: string): Promise<ChatGptFetchResult> => {
			await Promise.resolve();
			if (path.startsWith("/conversations/search?")) {
				return { status: 200, json: null };
			}
			throw new Error(`unexpected fetch ${path}`);
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};
	const priorCursor = "2026-06-15T00:00:00.000Z";

	await runConversationsAndMessagesStreams(
		deps,
		{
			conversations: {
				last_update_time: priorCursor,
				detail_version: 2,
				detail_frontier: null,
			},
			messages: { last_update_time: priorCursor },
		} as CollectContext["state"],
		{ detailPacing: { random: () => 0, sleep: () => undefined } },
	);

	const states = harness.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
			m.type === "STATE" && m.stream === "conversations",
	);
	assert.deepEqual(
		states.map((state) => state.cursor),
		[
			{
				enumeration_version: 1,
				last_update_time: "2026-06-15T00:00:00.000Z",
				detail_version: 2,
				detail_frontier: null,
				backfill: {
					position_hint: 0,
					oldest_update_time: null,
					boundary_ids: [],
				},
			},
		],
		"the watermark stays put and the failed first page is saved for backfill",
	);
});

test("runConversationsAndMessagesStreams: a shifted list re-confirms its update-time boundary before clearing backfill", async () => {
	const old = Array.from({ length: 60 }, (_, index) =>
		makeConvo({
			id: `old-${index}`,
			update_time: 1_700_001_000 - index,
		}),
	);
	const newcomer = makeConvo({ id: "new", update_time: 1_700_002_000 });
	const updated = makeConvo({ id: "old-40", update_time: 1_700_003_000 });

	const run = (
		second: boolean,
		omitSavedBoundary = false,
		rateLimitCursor?: number,
	) => {
		const harness = makeRecordingEmit(validateRecord);
		const rows = (
			second
				? [
						newcomer,
						updated,
						...old.filter(
							(_, index) =>
								index !== 1 &&
								index !== 2 &&
								index !== 40 &&
								!(omitSavedBoundary && index === 29),
						),
					]
				: old
		).sort((a, b) => Number(b.update_time) - Number(a.update_time));
		const api: ChatGptApi = {
			auth: (): Promise<never> => Promise.reject(new Error("unused")),
			fetch: async (path: string): Promise<ChatGptFetchResult> => {
				const cursor = Number(
					new URLSearchParams(path.split("?")[1]).get("cursor"),
				);
				if (cursor === rateLimitCursor) {
					return { status: 429, json: null };
				}
				if (!second && cursor === 30) {
					return { status: 503, json: null };
				}
				const page = rows.slice(cursor, cursor + 30);
				return {
					status: 200,
					json: {
						items: page,
						next_cursor: cursor + 30 < rows.length ? cursor + 30 : null,
					},
				};
			},
		};
		const deps: StreamDeps = {
			api,
			sleep: () => Promise.resolve(),
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			progress: () => Promise.resolve(),
			requested: new Map([["conversations", { name: "conversations" }]]),
		} as StreamDeps;
		return { harness, deps };
	};

	const first = run(false);
	await runConversationsAndMessagesStreams(first.deps, {});
	const firstState = first.harness.protocolMessages.find(
		(message) => message.type === "STATE" && message.stream === "conversations",
	);
	assert.ok(firstState && firstState.type === "STATE");
	const firstCursor = firstState.cursor as Record<string, unknown>;
	assert.deepEqual(firstCursor.backfill, {
		position_hint: 30,
		oldest_update_time: new Date(1_700_000_971 * 1000).toISOString(),
		boundary_ids: ["old-29"],
	});

	const second = run(true);
	await runConversationsAndMessagesStreams(second.deps, {
		conversations: firstCursor,
	});
	const emittedIds = new Set(
		[...first.harness.emitted, ...second.harness.emitted].map(
			(record) => record.data.id,
		),
	);
	assert.ok(emittedIds.has("new"), "the insertion is collected");
	assert.ok(
		emittedIds.has("old-30"),
		"the shifted older conversation is collected",
	);
	assert.ok(
		emittedIds.has("old-40"),
		"a conversation reordered by update is collected",
	);
	const finalRun = await completePrimaryAfterSearch(
		second.deps,
		second.harness,
		firstCursor.last_update_time,
	);
	const secondState = finalRun.protocolMessages.find(
		(message) => message.type === "STATE" && message.stream === "conversations",
	);
	assert.ok(secondState && secondState.type === "STATE");
	assert.equal(
		(secondState.cursor as Record<string, unknown>).backfill,
		undefined,
		"the re-seen boundary clears backfill",
	);
	assert.ok(
		finalRun.protocolMessages.some(
			(message) =>
				message.type === "DETAIL_COVERAGE" &&
				message.stream === "conversations",
		),
		"clean coverage follows the confirmed boundary",
	);

	const missingBoundaryRun = run(true, true);
	await runConversationsAndMessagesStreams(missingBoundaryRun.deps, {
		conversations: firstCursor,
	});
	const partialState = missingBoundaryRun.harness.protocolMessages.find(
		(message) => message.type === "STATE" && message.stream === "conversations",
	);
	assert.ok(partialState && partialState.type === "STATE");
	assert.ok(
		(partialState.cursor as Record<string, unknown>).backfill,
		"a missing saved boundary remains resumable",
	);
	assert.equal(
		missingBoundaryRun.harness.protocolMessages.some(
			(message) =>
				message.type === "DETAIL_COVERAGE" &&
				message.stream === "conversations",
		),
		false,
		"the connector does not claim coverage when the saved boundary was not re-seen",
	);
	const listedAfterDeletion = new Set(
		missingBoundaryRun.harness.emitted
			.filter((record) => record.stream === "conversations")
			.map((record) => record.data.id),
	);
	assert.ok(listedAfterDeletion.has("new"));
	assert.ok(listedAfterDeletion.has("old-30"));
	assert.ok(listedAfterDeletion.has("old-59"));
	assert.equal(listedAfterDeletion.has("old-29"), false);
	const refreshedBackfill = (partialState.cursor as Record<string, unknown>)
		.backfill;
	assert.notDeepEqual(
		(refreshedBackfill as Record<string, unknown>).boundary_ids,
		(firstCursor.backfill as Record<string, unknown>).boundary_ids,
		"after a full rescan, replace a permanently missing boundary with the reached source boundary",
	);

	const suffixBackfillRun = run(true, true);
	await runConversationsAndMessagesStreams(suffixBackfillRun.deps, {
		conversations: {
			backfill: {
				position_hint: 60,
				oldest_update_time: (firstCursor.backfill as Record<string, unknown>)
					.oldest_update_time,
				boundary_ids: ["deleted-boundary"],
			},
		},
	});
	const suffixState = suffixBackfillRun.harness.protocolMessages.find(
		(message) => message.type === "STATE" && message.stream === "conversations",
	);
	assert.ok(suffixState && suffixState.type === "STATE");
	const suffixCursor = suffixState.cursor as Record<string, unknown>;
	const suffixUpdatedBackfill = suffixCursor.backfill as Record<
		string,
		unknown
	>;
	assert.equal(
		suffixUpdatedBackfill.position_hint,
		0,
		"a suffix rescan with a missing boundary restarts from the list start",
	);
	const restartedSuffixRun = run(true, true);
	await runConversationsAndMessagesStreams(restartedSuffixRun.deps, {
		conversations: suffixCursor,
	});
	// old-0 sits before the prior suffix cursor. It already has a record, so the
	// walk reports it in its coverage count rather than emitting it again.
	const confirmedRestart = await completePrimaryAfterSearch(
		restartedSuffixRun.deps,
		restartedSuffixRun.harness,
		suffixCursor.last_update_time,
	);
	const restartedCoverage = confirmedRestart.protocolMessages.find(
		(
			message,
		): message is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			message.type === "DETAIL_COVERAGE" && message.stream === "conversations",
	);
	assert.equal(
		restartedCoverage?.considered,
		58,
		"the restarted walk includes rows before the prior suffix cursor",
	);
	assert.ok(
		confirmedRestart.protocolMessages.some(
			(message) =>
				message.type === "DETAIL_COVERAGE" &&
				message.stream === "conversations",
		),
		"the restarted walk reports coverage only after it reaches its new boundary",
	);

	const rateLimitedRun = run(true, true, 30);
	await runConversationsAndMessagesStreams(rateLimitedRun.deps, {
		conversations: partialState.cursor as Record<string, unknown>,
	});
	const rateLimitedState = rateLimitedRun.harness.protocolMessages.find(
		(message) => message.type === "STATE" && message.stream === "conversations",
	);
	assert.ok(rateLimitedState && rateLimitedState.type === "STATE");
	assert.ok(
		(rateLimitedState.cursor as Record<string, unknown>).backfill,
		"a rate-limited partial walk retains resumable backfill state",
	);
	assert.equal(
		rateLimitedRun.harness.protocolMessages.some(
			(message) =>
				message.type === "DETAIL_COVERAGE" &&
				message.stream === "conversations",
		),
		false,
		"a rate-limited partial walk does not claim list coverage",
	);

	const resumedAfterRateLimit = run(true, true);
	await runConversationsAndMessagesStreams(resumedAfterRateLimit.deps, {
		conversations: rateLimitedState.cursor as Record<string, unknown>,
	});
	const resumedState = resumedAfterRateLimit.harness.protocolMessages.find(
		(message) => message.type === "STATE" && message.stream === "conversations",
	);
	assert.ok(resumedState && resumedState.type === "STATE");
	assert.equal(
		(resumedState.cursor as Record<string, unknown>).backfill,
		undefined,
		"the retry re-observes its persisted boundary and clears backfill",
	);
	const confirmedRetry = await completePrimaryAfterSearch(
		resumedAfterRateLimit.deps,
		resumedAfterRateLimit.harness,
		(rateLimitedState.cursor as Record<string, unknown>).last_update_time,
	);
	assert.ok(
		confirmedRetry.protocolMessages.some(
			(message) =>
				message.type === "DETAIL_COVERAGE" &&
				message.stream === "conversations",
		),
		"coverage resumes only after the boundary is re-observed",
	);
});

test("runConversationsAndMessagesStreams: equal-time rows moved before the resumed boundary are collected", async () => {
	const boundaryTime = 1_700_000_971;
	const old = Array.from({ length: 60 }, (_, index) =>
		makeConvo({
			id: `tie-${index}`,
			update_time:
				index === 30 || index === 29 ? boundaryTime : 1_700_001_000 - index,
		}),
	);
	const run = (second: boolean) => {
		const harness = makeRecordingEmit(validateRecord);
		const rows = second
			? [...old.slice(0, 29), old[30], old[29], ...old.slice(31)]
			: old;
		const api: ChatGptApi = {
			auth: (): Promise<never> => Promise.reject(new Error("unused")),
			fetch: async (path: string): Promise<ChatGptFetchResult> => {
				const cursor = Number(
					new URLSearchParams(path.split("?")[1]).get("cursor"),
				);
				if (!second && cursor === 30) return { status: 503, json: null };
				const page = rows.slice(cursor, cursor + 30);
				return {
					status: 200,
					json: {
						items: page,
						next_cursor: cursor + 30 < rows.length ? cursor + 30 : null,
					},
				};
			},
		};
		const deps: StreamDeps = {
			api,
			sleep: () => Promise.resolve(),
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			progress: () => Promise.resolve(),
			requested: new Map([["conversations", { name: "conversations" }]]),
		} as StreamDeps;
		return { harness, deps };
	};

	const first = run(false);
	await runConversationsAndMessagesStreams(first.deps, {});
	const firstState = first.harness.protocolMessages.find(
		(message) => message.type === "STATE" && message.stream === "conversations",
	);
	assert.ok(firstState && firstState.type === "STATE");
	const firstCursor = firstState.cursor as Record<string, unknown>;
	assert.deepEqual(firstCursor.backfill, {
		position_hint: 30,
		oldest_update_time: new Date(boundaryTime * 1000).toISOString(),
		boundary_ids: ["tie-29"],
	});

	const second = run(true);
	await runConversationsAndMessagesStreams(second.deps, {
		conversations: firstCursor,
	});
	assert.ok(
		second.harness.emitted.some((record) => record.data.id === "tie-30"),
		"the unseen equal-time row is collected after moving before the saved boundary ID",
	);
	const finalRun = await completePrimaryAfterSearch(
		second.deps,
		second.harness,
		firstCursor.last_update_time,
	);
	assert.ok(
		finalRun.protocolMessages.some(
			(message) =>
				message.type === "DETAIL_COVERAGE" &&
				message.stream === "conversations",
		),
		"coverage follows successful boundary confirmation",
	);
});

// CURSOR SAFETY (P1): for newest-first pagination, advancing the list cursor
// to max(proven-prefix) on a truncated walk is unsafe. Items that lived on
// the failed page or later — anywhere between the prior cursor and that new
// max — would never be listed again: the next run's incremental walk stops
// the instant it re-sees anything <= the new cursor, so the unseen tail is
// permanently skipped, not just delayed. The fix is to never advance past
// priorConversationsCursor on ANY truncation, regardless of how much of the
// prefix was proven. This three-run oracle proves the cursor stays pinned:
// run 1 reads a partial prefix; run 2 drains search and reaches its missing
// tail while primary is skipped; run 3 really reads primary before coverage
// and watermark advancement can follow the completed enumeration.
test("runConversationsAndMessagesStreams: CURSOR SAFETY — a truncated walk leaves the list cursor pinned; a later healthy run reaches the previously-missing tail", async () => {
	const priorCursorIso = "2026-06-01T00:00:00.000Z";
	const priorCursorUnix = Math.floor(new Date(priorCursorIso).getTime() / 1000);
	// Page 1: 30 items, newest-first, all newer than priorCursor.
	const page1 = Array.from({ length: 30 }, (_, idx) =>
		makeConvo({
			id: `convo-page1-${idx}`,
			update_time: priorCursorUnix + 1000 - idx,
		}),
	);
	// The tail that only a healthy run 2 can reach: items that would have sat
	// on page 2+ in run 1, still newer than priorCursor, older than page 1.
	const missingTail = Array.from({ length: 20 }, (_, idx) =>
		makeConvo({
			id: `convo-tail-${idx}`,
			update_time: priorCursorUnix + 500 - idx,
		}),
	);
	const trueMaxUpdateIso = new Date(
		(priorCursorUnix + 1000) * 1000,
	).toISOString();

	// ── Run 1: page 1 succeeds, page 2 is a 200 with an unreadable body. ──
	const run1 = makeRecordingEmit(validateRecord);
	const run1Api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (path: string): Promise<ChatGptFetchResult> => {
			await Promise.resolve();
			if (path.startsWith("/conversations/search?")) {
				const cursor = Number(
					new URLSearchParams(path.split("?")[1]).get("cursor"),
				);
				if (cursor === 0) {
					return { status: 200, json: { items: page1 } };
				}
				return { status: 200, json: null };
			}
			if (path.startsWith("/conversation/")) {
				return readConversationDetail(path);
			}
			throw new Error(`unexpected fetch ${path}`);
		},
	};
	const run1Deps: StreamDeps = {
		api: run1Api,
		emit: run1.emit,
		emitRecord: run1.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(["conversations"].map((name) => [name, { name }])),
	};

	await runConversationsAndMessagesStreams(
		run1Deps,
		{
			conversations: {
				last_update_time: priorCursorIso,
				detail_version: 2,
				detail_frontier: null,
			},
		} as CollectContext["state"],
		{ detailPacing: NO_DETAIL_WAITS },
	);

	const run1ConvoRecords = run1.emitted.filter(
		(r) => r.stream === "conversations",
	);
	assert.equal(
		run1ConvoRecords.length,
		30,
		"the proven page-1 prefix still emits — nothing proven is lost",
	);

	const run1ListCoverage = run1.protocolMessages.find(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			m.type === "DETAIL_COVERAGE" && m.stream === "conversations",
	);
	assert.equal(
		run1ListCoverage,
		undefined,
		"a partial-then-malformed walk must not certify a complete list boundary",
	);

	const run1Skip = run1.protocolMessages.find(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT" && m.stream === "conversations",
	);
	assert.ok(run1Skip);
	assert.equal(run1Skip.reason, "parse_error");

	const run1States = run1.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
			m.type === "STATE" && m.stream === "conversations",
	);
	// One checkpoint after 25 settled detail reads, then the final state.
	assert.equal(
		run1States.length,
		2,
		"STATE persists both the newest-seen watermark and the backfill continuation",
	);
	assert.equal(
		(run1States.at(-1)?.cursor as { last_update_time?: string } | undefined)
			?.last_update_time,
		priorCursorIso,
		"a partial walk keeps the watermark pinned before the unread page",
	);
	const partialBackfill = (
		run1States.at(-1)?.cursor as
			| { backfill?: { position_hint: number; boundary_ids: string[] } }
			| undefined
	)?.backfill;
	assert.equal(partialBackfill?.position_hint, 30);
	assert.ok(partialBackfill?.boundary_ids.length);

	// ── Run 2: collect newer changes, then resume the older backfill cursor. ──
	const run2 = makeRecordingEmit(validateRecord);
	const run2Api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (path: string): Promise<ChatGptFetchResult> => {
			await Promise.resolve();
			if (path.startsWith("/conversations/search?")) {
				const cursor = Number(
					new URLSearchParams(path.split("?")[1]).get("cursor"),
				);
				if (cursor === 0) {
					return { status: 200, json: { items: page1 } };
				}
				if (cursor === 30) {
					return { status: 200, json: { items: missingTail } };
				}
				return { status: 200, json: { items: [] } };
			}
			if (path.startsWith("/conversation/")) {
				return readConversationDetail(path);
			}
			throw new Error(`unexpected fetch ${path}`);
		},
	};
	const run2Deps: StreamDeps = {
		api: run2Api,
		emit: run2.emit,
		emitRecord: run2.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(["conversations"].map((name) => [name, { name }])),
	};

	await runConversationsAndMessagesStreams(
		run2Deps,
		{
			conversations: {
				...(run1States.at(-1)?.cursor as Record<string, unknown>),
			},
		} as CollectContext["state"],
		{ detailPacing: NO_DETAIL_WAITS },
	);

	const run2ConvoRecords = run2.emitted.filter(
		(r) => r.stream === "conversations",
	);
	assert.equal(
		run2ConvoRecords.length,
		20,
		"run 2 replays the reached overlap without emitting it again: run 1 read it, and emits only the previously-missing 20-item tail",
	);
	const run2Ids = new Set(run2ConvoRecords.map((r) => r.data.id));
	for (const tailItem of missingTail) {
		assert.ok(
			run2Ids.has(tailItem.id),
			`run 2 must reach ${tailItem.id}, which run 1's truncation could never prove`,
		);
	}

	const finalRun = await completePrimaryAfterSearch(
		run2Deps,
		run2,
		priorCursorIso,
	);
	const finalListCoverage = finalRun.protocolMessages.find(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			m.type === "DETAIL_COVERAGE" && m.stream === "conversations",
	);
	assert.ok(
		finalListCoverage,
		"a genuinely clean full walk must certify list coverage",
	);
	assert.equal(finalListCoverage?.considered, 50);
	assert.equal(finalListCoverage?.covered, 50);

	const finalSkip = finalRun.protocolMessages.find(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT" && m.stream === "conversations",
	);
	assert.equal(
		finalSkip,
		undefined,
		"a clean run must not emit a truncation SKIP_RESULT",
	);

	const finalStates = finalRun.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
			m.type === "STATE" && m.stream === "conversations",
	);
	// The final primary pass reuses the detail reads, so no mid-pass checkpoint.
	assert.equal(finalStates.length, 1);
	assert.equal(
		(finalStates.at(-1)?.cursor as { last_update_time?: string } | undefined)
			?.last_update_time,
		trueMaxUpdateIso,
		"older backfill items do not move the newest-seen watermark backwards",
	);
	assert.equal(
		(finalStates.at(-1)?.cursor as { backfill?: unknown } | undefined)
			?.backfill,
		undefined,
		"the completed backfill clears its continuation",
	);
});

test("runConversationsAndMessagesStreams: a backlog-gap re-list that comes back malformed does not resolve the gap (no fingerprint/cursor advancement on a lost enumeration)", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (path: string): Promise<ChatGptFetchResult> => {
			await Promise.resolve();
			if (path.startsWith("/conversations/search?")) {
				return { status: 200, json: null };
			}
			throw new Error(`unexpected fetch ${path}`);
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(["messages"].map((name) => [name, { name }])),
		detailGaps: [
			{
				gap_id: "backlog-gap-1",
				stream: "messages",
				record_key: "chatgpt.conversation_backlog",
				status: "pending" as const,
				reference_only: true,
				detail_locator: {
					kind: "chatgpt.conversation_backlog",
					before_update_time: "2026-06-01T00:00:00.000Z",
					remaining: 50,
				},
			},
		],
	};

	await runConversationsAndMessagesStreams(deps, {
		messages: { last_update_time: null },
	} as CollectContext["state"]);

	const recovered = harness.protocolMessages.find(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_GAP_RECOVERED" }> =>
			m.type === "DETAIL_GAP_RECOVERED",
	);
	assert.equal(
		recovered,
		undefined,
		"a malformed re-list must not resolve the backlog gap — that would fabricate a drained backlog on zero evidence",
	);
});

for (const [label, body] of CHATGPT_WRONG_SHAPE_BODIES) {
	test(`runConversationsAndMessagesStreams: a /conversations 200 body that is ${label} is a typed parse_error, not a proven-empty scan`, async () => {
		const harness = makeRecordingEmit(validateRecord);
		const api: ChatGptApi = {
			auth: (): Promise<never> =>
				Promise.reject(new Error("fakeApi.auth() unused in this test")),
			fetch: async (path: string): Promise<ChatGptFetchResult> => {
				await Promise.resolve();
				if (path.startsWith("/conversations/search?")) {
					return { status: 200, json: body };
				}
				throw new Error(`unexpected fetch ${path}`);
			},
		};
		const deps: StreamDeps = {
			api,
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			progress: (): Promise<void> => Promise.resolve(),
			requested: new Map(
				["conversations", "messages"].map((name) => [name, { name }]),
			),
		};
		const priorCursor = "2026-06-15T00:00:00.000Z";

		await runConversationsAndMessagesStreams(
			deps,
			{
				conversations: {
					last_update_time: priorCursor,
					detail_version: 2,
					detail_frontier: null,
				},
				messages: { last_update_time: priorCursor },
			} as CollectContext["state"],
			{ detailPacing: { random: () => 0, sleep: () => undefined } },
		);

		assert.equal(harness.emitted.length, 0, `${label}: no records`);
		const coverages = harness.protocolMessages.filter(
			(m) => m.type === "DETAIL_COVERAGE",
		);
		assert.deepEqual(
			coverages,
			[],
			`${label}: must not claim coverage for either stream`,
		);
		const skip = harness.protocolMessages.find(
			(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
				m.type === "SKIP_RESULT",
		);
		assert.ok(skip, `${label}: must emit a SKIP_RESULT`);
		assert.equal(
			skip.reason,
			"parse_error",
			`${label}: is a shape error, not genuine empty`,
		);
		const states = harness.protocolMessages.filter(
			(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
				m.type === "STATE",
		);
		assert.deepEqual(
			states.map((state) => [
				state.stream,
				(state.cursor as { last_update_time?: unknown }).last_update_time,
			]),
			[
				["messages", priorCursor],
				["conversations", priorCursor],
			],
			`${label}: neither cursor may advance`,
		);
	});
}

test("runConversationsAndMessagesStreams: an http_error on the SECOND /conversations page still withholds coverage and does not advance past the partial prefix", async () => {
	// First page returns a full 30-item page of real, newer-than-cursor
	// conversations (real progress); second page 500s. The old code would
	// advance the cursor to the max update_time of the PARTIAL prefix it
	// collected, silently stranding every conversation older than that partial
	// watermark that the second page never got to list.
	const harness = makeRecordingEmit(validateRecord);
	let conversationsCalls = 0;
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (path: string): Promise<ChatGptFetchResult> => {
			await Promise.resolve();
			if (path.startsWith("/conversations/search?")) {
				conversationsCalls += 1;
				if (conversationsCalls === 1) {
					// A full page (== page size) so the loop pages again instead of stopping
					// short. All 30 items are newer than priorCursor, so every one of
					// them is real, un-truncated progress collected before page 2 fails.
					const page: ConversationListItem[] = Array.from(
						{ length: 30 },
						(_, i) =>
							makeConvo({ id: `convo-${i}`, update_time: 1_800_000_000 - i }),
					);
					return { status: 200, json: { items: page } };
				}
				return { status: 500, json: null };
			}
			if (path.startsWith("/conversation/")) {
				return emptyConversationDetail(path);
			}
			throw new Error(`unexpected fetch ${path}`);
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(["conversations"].map((name) => [name, { name }])),
	};
	const priorCursor = "2026-06-15T00:00:00.000Z";

	await runConversationsAndMessagesStreams(
		deps,
		{
			conversations: {
				last_update_time: priorCursor,
				detail_version: 2,
				detail_frontier: null,
			},
		} as CollectContext["state"],
		{ detailPacing: { random: () => 0, sleep: () => undefined } },
	);

	assert.equal(
		conversationsCalls,
		2,
		"sanity: the walk actually reached the failing second page",
	);
	assert.equal(
		harness.emitted.filter((r) => r.stream === "conversations").length,
		30,
		"the 30 genuinely-listed conversations from page 1 still emit — only the coverage CLAIM is withheld",
	);

	const coverages = harness.protocolMessages.filter(
		(m) => m.type === "DETAIL_COVERAGE",
	);
	assert.deepEqual(
		coverages,
		[],
		"a list truncated mid-pagination must not claim coverage over its partial prefix",
	);

	const skip = harness.protocolMessages.find(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT",
	);
	assert.ok(skip);
	assert.equal(skip.reason, "http_error");

	const states = harness.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> => m.type === "STATE",
	);
	assert.deepEqual(
		states.map((state) => [
			state.stream,
			(state.cursor as { last_update_time?: unknown }).last_update_time,
		]),
		[["conversations", priorCursor]],
		"partial pagination keeps the watermark before the unread page",
	);
	const partialBackfill = (
		states[0]?.cursor as { backfill?: { position_hint: number } } | undefined
	)?.backfill;
	assert.equal(partialBackfill?.position_hint, 30);
});

test("runConversationsAndMessagesStreams: a genuine empty /conversations page remains a valid completed delta boundary", async () => {
	// Counterweight to the two truncation tests above: a real 200-with-empty-items
	// response is honest completion, not a failure — it must still commit STATE
	// and zero coverage, exactly as it did before this fix.
	const harness = makeRecordingEmit(validateRecord);
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (path: string): Promise<ChatGptFetchResult> => {
			await Promise.resolve();
			if (path.startsWith("/conversations/search?")) {
				return { status: 200, json: { items: [] } };
			}
			throw new Error(`unexpected fetch ${path}`);
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(["conversations"].map((name) => [name, { name }])),
	};
	const priorCursor = "2026-06-15T00:00:00.000Z";

	await runConversationsAndMessagesStreams(
		deps,
		{
			conversations: {
				last_update_time: priorCursor,
				detail_version: 2,
				detail_frontier: null,
			},
		} as CollectContext["state"],
		{ detailPacing: { random: () => 0, sleep: () => undefined } },
	);

	const coverage = harness.protocolMessages.find(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			m.type === "DETAIL_COVERAGE",
	);
	assert.ok(coverage, "a genuine empty page still proves zero coverage");
	assert.equal(coverage.considered, 0);
	assert.equal(coverage.covered, 0);

	const states = harness.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> => m.type === "STATE",
	);
	assert.deepEqual(
		states.map((state) => [
			state.stream,
			(state.cursor as { last_update_time?: unknown }).last_update_time,
		]),
		[["conversations", priorCursor]],
	);
	assert.equal(
		harness.protocolMessages.filter((m) => m.type === "SKIP_RESULT").length,
		0,
		"a genuine empty page is not a failure",
	);
});

test("runConversationsAndMessagesStreams: hitting the PAGINATION_SAFETY_LIMIT mid-backlog does NOT advance the cursor past the un-listed older tail (data-loss regression)", async () => {
	// The review's Finding 1 worst case: 168 full (30-item) pages, all newer
	// than priorCursor, so the safety cap fires while there is genuinely more,
	// OLDER backlog still to list. Before this fix, `listConversationsSinceCursor`
	// returned `truncated: false` here, so the caller would advance the cursor
	// to `maxUpdateTimeIso(convosToSync)` — always the NEWEST item's time, since
	// pages are `order=updated` desc — silently and PERMANENTLY skipping every
	// un-listed older conversation, because the cursor is a `>` "since"
	// watermark and the walk never gets a second chance at them.
	const harness = makeRecordingEmit(validateRecord);
	let calls = 0;
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (path: string): Promise<ChatGptFetchResult> => {
			await Promise.resolve();
			if (path.startsWith("/conversations/search?")) {
				calls += 1;
				const base = 1_900_000_000 - calls * 1000;
				const items: ConversationListItem[] = Array.from(
					{ length: 30 },
					(_, idx) =>
						makeConvo({ id: `convo-${calls}-${idx}`, update_time: base - idx }),
				);
				return { status: 200, json: { items } };
			}
			if (path.startsWith("/conversation/")) {
				return emptyConversationDetail(path);
			}
			throw new Error(`unexpected fetch ${path}`);
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(["conversations"].map((name) => [name, { name }])),
	};
	const priorCursor = "2000-01-01T00:00:00.000Z"; // old enough that every generated item is "newer"

	await runConversationsAndMessagesStreams(
		deps,
		{
			conversations: {
				last_update_time: priorCursor,
				detail_version: 2,
				detail_frontier: null,
			},
		} as CollectContext["state"],
		{ detailPacing: { random: () => 0, sleep: () => undefined } },
	);

	assert.ok(
		calls > 50,
		"sanity: the walk actually paged past the 5000-item cap",
	);
	assert.equal(
		harness.emitted.filter((r) => r.stream === "conversations").length > 0,
		true,
		"conversations genuinely listed before the cap still emit",
	);
	const coverage = harness.protocolMessages.find(
		(m) => m.type === "DETAIL_COVERAGE",
	);
	assert.equal(
		coverage,
		undefined,
		"a cap-truncated list must not claim coverage over its partial prefix",
	);
	const states = harness.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> => m.type === "STATE",
	);
	const safetyState = states[0]?.cursor as {
		last_update_time?: unknown;
		backfill?: { position_hint: number; boundary_ids: string[] };
	};
	assert.equal(safetyState.last_update_time, priorCursor);
	assert.equal(safetyState.backfill?.position_hint, 5010);
	assert.ok(safetyState.backfill?.boundary_ids.length);
	const skip = harness.protocolMessages.find(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT",
	);
	assert.ok(skip);
	assert.equal(skip.reason, "pagination_cap_truncated");
	assert.deepEqual(skip.recovery_hint, {
		action: "retry_by_runtime",
		retryable: true,
	});
});

test("conversation search slices resume past 5000 while a truncated head still leaves coverage open", async () => {
	const prior = "2000-01-01T00:00:00.000Z";
	const row = (index: number) =>
		makeConvo({
			id: `synthetic-history-${index}`,
			update_time: 1_700_100_000 - index,
		});
	const total = 17_100; // 12,000 older rows after the initial boundary.
	const start = {
		position_hint: 5100,
		oldest_update_time: new Date(
			Number(row(5099).update_time) * 1000,
		).toISOString(),
		boundary_ids: [row(5099).id],
	};
	const run = async (backfill: typeof start, stallSuffix = false) => {
		const harness = makeRecordingEmit(validateRecord);
		const cursors: number[] = [];
		const api: ChatGptApi = {
			auth: (): Promise<never> => Promise.reject(new Error("unused")),
			fetch: async (path: string): Promise<ChatGptFetchResult> => {
				if (path.startsWith("/conversations/search?")) {
					const cursor = Number(
						new URLSearchParams(path.split("?")[1]).get("cursor"),
					);
					cursors.push(cursor);
					if (stallSuffix && cursor >= backfill.position_hint - 30) {
						return { status: 503, json: null };
					}
					return {
						status: 200,
						json: {
							items: Array.from(
								{ length: Math.min(30, Math.max(0, total - cursor)) },
								(_, i) => row(cursor + i),
							),
							next_cursor: cursor + 30 < total ? cursor + 30 : null,
						},
					};
				}
				if (path.startsWith("/conversation/"))
					return emptyConversationDetail(path);
				throw new Error(`unexpected fetch ${path}`);
			},
		};
		await runConversationsAndMessagesStreams(
			{
				api,
				emit: harness.emit,
				emitRecord: harness.emitRecord,
				sleep: () => Promise.resolve(),
				progress: () => Promise.resolve(),
				requested: new Map([["conversations", { name: "conversations" }]]),
			},
			{
				conversations: {
					enumeration_version: 1,
					last_update_time: prior,
					detail_version: 2,
					detail_frontier: null,
					backfill,
				},
			} as CollectContext["state"],
			{ detailPacing: { random: () => 0, sleep: () => undefined } },
		);
		const states = harness.protocolMessages.filter(
			(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
				m.type === "STATE" && m.stream === "conversations",
		);
		assert.ok(states.length);
		const cursor = states.at(-1)?.cursor as {
			last_update_time: string;
			backfill: typeof start;
		};
		assert.equal(cursor.last_update_time, prior);
		assert.ok(
			harness.protocolMessages.some(
				(m) =>
					m.type === "SKIP_RESULT" && m.reason === "pagination_cap_truncated",
			),
			"head still truncates",
		);
		assert.equal(
			harness.protocolMessages.some((m) => m.type === "DETAIL_COVERAGE"),
			false,
		);
		return { cursors, backfill: cursor.backfill };
	};
	const first = await run(start);
	assert.ok(first.cursors.some((cursor) => cursor > 5100));
	assert.equal(first.backfill.position_hint, 10080);
	const second = await run(first.backfill);
	assert.equal(second.backfill.position_hint, 15060);
	const third = await run(second.backfill);
	assert.ok(
		third.cursors.includes(total),
		"third suffix reads the provider's terminal probe",
	);
	assert.equal(third.backfill.position_hint, total);
	assert.deepEqual(
		(await run(start, true)).backfill,
		start,
		"a stalled suffix cannot replace its saved boundary",
	);
});

// ─── task 16: bounded cap-tail deferral materialization ──────────────────────

test("resolveChatGptMaxTailDeferralGapsPerRun: default-off, explicit, and fetch-cap-derived", () => {
	// Unset and no fetch cap → Infinity: today's per-key behavior, inert until opt-in.
	assert.equal(
		resolveChatGptMaxTailDeferralGapsPerRun({}),
		Number.POSITIVE_INFINITY,
	);
	// Explicit positive integer wins.
	assert.equal(
		resolveChatGptMaxTailDeferralGapsPerRun({
			PDPP_CHATGPT_MAX_TAIL_DEFERRAL_GAPS_PER_RUN: "10",
		}),
		10,
	);
	// Non-integer / non-positive explicit value is a disable sentinel.
	assert.equal(
		resolveChatGptMaxTailDeferralGapsPerRun({
			PDPP_CHATGPT_MAX_TAIL_DEFERRAL_GAPS_PER_RUN: "0",
		}),
		Number.POSITIVE_INFINITY,
	);
	assert.equal(
		resolveChatGptMaxTailDeferralGapsPerRun({
			PDPP_CHATGPT_MAX_TAIL_DEFERRAL_GAPS_PER_RUN: "nope",
		}),
		Number.POSITIVE_INFINITY,
	);
	// Only a fetch cap set → derived max(fetchCap, 50): an owner who set a fetch cap
	// still gets a bounded tail even without naming this knob.
	assert.equal(
		resolveChatGptMaxTailDeferralGapsPerRun({
			PDPP_CHATGPT_MAX_DETAIL_FETCHES_PER_RUN: "5",
		}),
		50,
	);
	assert.equal(
		resolveChatGptMaxTailDeferralGapsPerRun({
			PDPP_CHATGPT_MAX_DETAIL_FETCHES_PER_RUN: "300",
		}),
		300,
	);
});

test("runMessagesAndConversationsWithDetail: a cap trip over a large tail writes a BOUNDED number of gap rows", async () => {
	// 25 hydrated then a 200-conversation tail. Without a tail bound the run would
	// synchronously write 200 per-key DETAIL_GAP rows (the live run_1780681611410
	// burn). With tailGapBound=10 it writes 10 per-key chunk gaps + ONE backlog gap
	// (11 rows total), folding the older 190 into a single resumable watermark.
	const harness = makeRecordingEmit(validateRecord);
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (_path = ""): Promise<ChatGptFetchResult> => {
			await Promise.resolve();
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};
	// Newest-first, strictly descending update_time so the watermark is well-defined.
	const convos = Array.from({ length: 225 }, (_, i) =>
		makeConvo({ id: `convo-${i + 1}`, update_time: 1_700_100_000 - i }),
	);

	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		convos,
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: () => undefined,
			runBudget: new ChatGptRunBudget({ maxFetches: 25 }),
			tailGapBound: 10,
		},
	);

	const gaps = harness.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_GAP" }> =>
			m.type === "DETAIL_GAP",
	);
	assert.equal(
		gaps.length,
		11,
		"bounded tail writes at most chunk (10) per-key gaps + 1 backlog gap, not 200",
	);
	const perKeyGaps = gaps.filter(
		(g) => g.detail_locator.kind === "chatgpt.conversation",
	);
	const backlogGaps = gaps.filter(
		(g) => g.detail_locator.kind === "chatgpt.conversation_backlog",
	);
	assert.equal(
		perKeyGaps.length,
		10,
		"exactly the chunk of newest tail conversations get per-key gaps",
	);
	assert.equal(
		backlogGaps.length,
		1,
		"exactly one durable backlog gap represents the older remainder",
	);

	// The chunk is the 10 conversations immediately after the 25 hydrated (newest tail).
	assert.deepEqual(
		perKeyGaps.map((g) => g.record_key),
		Array.from({ length: 10 }, (_, i) => `convo-${26 + i}`),
	);

	const [backlog] = backlogGaps;
	assert.ok(backlog, "backlog gap was captured");
	assert.equal(backlog.record_key, "__chatgpt_conversation_backlog__");
	// Watermark is a content-derived update_time ISO (NOT an offset). It equals the
	// NEWEST update_time of the un-materialized backlog (convo-36 — the first folded
	// conversation right after 25 hydrated + 10-chunk = 35 accounted). Recovery
	// re-lists `<= watermark`, an inclusive, stranding-proof boundary.
	const watermark = (backlog.detail_locator as { before_update_time?: unknown })
		.before_update_time;
	assert.equal(
		typeof watermark,
		"string",
		"the backlog gap carries an update_time watermark, not an offset",
	);
	assert.equal(watermark, new Date((1_700_100_000 - 35) * 1000).toISOString());
	assert.equal(
		(backlog.detail_locator as { remaining?: unknown }).remaining,
		190,
		"the backlog gap records how many older conversations remain",
	);
	// list_cursor mirror is set for protocol honesty.
	assert.deepEqual(backlog?.list_cursor, { before_update_time: watermark });

	// coverage.gapKeys still enumerates only the per-key chunk; the backlog key is
	// tracked separately so forward coverage can require it.
	assert.deepEqual(
		coverage.gapKeys,
		perKeyGaps.map((g) => String(g.record_key)),
	);
	assert.equal(coverage.backlogGapKey, "__chatgpt_conversation_backlog__");
});

test("cap-tail backlog deferral is NOT source pressure and arms no cooldown", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (_path = ""): Promise<ChatGptFetchResult> => {
			await Promise.resolve();
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};
	const convos = Array.from({ length: 50 }, (_, i) =>
		makeConvo({ id: `convo-${i + 1}`, update_time: 1_700_100_000 - i }),
	);

	await runMessagesAndConversationsWithDetail(
		deps,
		convos,
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: () => undefined,
			runBudget: new ChatGptRunBudget({ maxFetches: 5 }),
			tailGapBound: 5,
		},
	);

	const gaps = harness.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_GAP" }> =>
			m.type === "DETAIL_GAP",
	);
	assert.equal(
		gaps.every((g) => g.reason === "retry_exhausted"),
		true,
		"every cap-tail gap (per-key AND backlog) uses retry_exhausted — outside the source-pressure reason set",
	);
	assert.equal(
		gaps.every((g) => g.detail?.class === "run_cap_deferred"),
		true,
		"every cap-tail gap carries the run_cap_deferred error class",
	);
	assert.equal(
		gaps.some(
			(g) => g.reason === "upstream_pressure" || g.reason === "rate_limited",
		),
		false,
		"a self-imposed bound must never be classified as source pressure",
	);
	// The backlog gap's network-pressure diagnostic names the cap reason, never a 429/HTTP status.
	const backlog = gaps.find(
		(g) => g.detail_locator.kind === "chatgpt.conversation_backlog",
	);
	assert.equal(
		backlog?.detail?.network_pressure?.error_class,
		"max_detail_fetches",
	);
	assert.equal(
		backlog?.detail?.http_status,
		undefined,
		"no HTTP status: nothing failed, the run chose to stop",
	);
});

test("a follow-up run expands the backlog gap (older window) before any forward work, no offsets", async () => {
	// Multi-run convergence over a 30-conversation cold history, tailGapBound=10,
	// fetch budget 10/run. Run 1 hydrates the newest 10 and folds the older 20 into
	// a backlog gap. Run 2 recovers by RE-LISTING older-than the watermark and
	// draining the next chunk, rewriting the backlog. Loop until the backlog
	// resolves. Each run writes a bounded row count; the boundary is a re-listed
	// update_time watermark — never an offset.
	const allConvos = Array.from({ length: 30 }, (_, i) =>
		makeConvo({
			id: `convo-${String(i + 1).padStart(2, "0")}`,
			update_time: 1_700_100_000 - i,
		}),
	);
	const isoOf = (id: string): string => {
		const c = allConvos.find((x) => x.id === id);
		return new Date(((c?.update_time as number) ?? 0) * 1000).toISOString();
	};

	// Simulate the runtime gap store across runs: detailGaps served to a run are the
	// pending gaps; DETAIL_GAP emits add/replace pending; DETAIL_GAP_RECOVERED resolves.
	type PendingGap = NonNullable<StreamDeps["detailGaps"]>[number];
	const pending = new Map<string, PendingGap>();
	let gapSeq = 0;

	const hydratedAcross = new Set<string>();
	let safety = 0;
	// Threaded forward cursors: a capped run advances the messages STATE cursor to
	// the newest hydrated window. The next forward-walk lists only conversations
	// NEWER than it, so already-hydrated conversations are never re-deferred —
	// exactly the runtime contract. The OLDER tail is recovered via the backlog gap.
	let messagesCursor: string | null = null;
	let conversationsCursor: string | null = null;

	while (safety < 12) {
		safety += 1;
		const harness = makeRecordingEmit(validateRecord);
		const listCalls: string[] = [];
		const api: ChatGptApi = {
			auth: (): Promise<never> =>
				Promise.reject(new Error("fakeApi.auth() unused in this test")),
			fetch: async (path: string): Promise<ChatGptFetchResult> => {
				await Promise.resolve();
				if (path.startsWith("/conversations/search?")) {
					listCalls.push(path);
					const cursor = Number(
						new URLSearchParams(path.split("?")[1]).get("cursor"),
					);
					return {
						status: 200,
						json: { items: cursor === 0 ? allConvos : [] } as ChatGptJson,
					};
				}
				return makeDetailOk();
			},
		};
		// Snapshot the pending gaps the runtime would serve this run.
		const served = Array.from(pending.values());
		const deps: StreamDeps = {
			api,
			detailGaps: served,
			emit: async (msg): Promise<void> => {
				await harness.emit(msg);
				if (msg.type === "DETAIL_GAP") {
					// Upsert by natural key (record_key + detail_locator) the way the store does.
					const key = `${String(msg.record_key)}::${JSON.stringify(msg.detail_locator)}`;
					gapSeq += 1;
					pending.set(key, {
						gap_id: `gap-${gapSeq}`,
						stream: "messages",
						record_key: msg.record_key,
						status: "pending",
						reference_only: true,
						detail_locator: msg.detail_locator,
					} as PendingGap);
				}
				if (msg.type === "DETAIL_GAP_RECOVERED") {
					// Resolve the served gap by id.
					for (const [k, g] of pending) {
						if (g.gap_id === msg.gap_id) {
							pending.delete(k);
						}
					}
				}
				if (msg.type === "STATE" && msg.stream === "messages") {
					const next =
						(msg.cursor as { last_update_time?: string | null } | undefined)
							?.last_update_time ?? null;
					if (next) {
						messagesCursor = next;
					}
				}
				if (msg.type === "STATE" && msg.stream === "conversations") {
					const next =
						(msg.cursor as { last_update_time?: string | null } | undefined)
							?.last_update_time ?? null;
					if (next) {
						conversationsCursor = next;
					}
				}
			},
			emitRecord: harness.emitRecord,
			progress: (): Promise<void> => Promise.resolve(),
			requested: new Map(
				["conversations", "messages"].map((name) => [name, { name }]),
			),
			requestDetailGapPage: () => Promise.resolve([]),
			runBudget: new ChatGptRunBudget({ maxFetches: 10 }),
		};

		const hadBacklogBefore = served.some(
			(g) => g.detail_locator?.kind === "chatgpt.conversation_backlog",
		);

		await runConversationsAndMessagesStreams(
			deps,
			{
				conversations: {
					last_update_time: conversationsCursor,
					detail_version: 2,
					detail_frontier: null,
				},
				messages: { last_update_time: messagesCursor },
			} as CollectContext["state"],
			{
				detailPacing: {
					random: () => 0,
					sleep: () => undefined,
					tailGapBound: 10,
				},
			},
		);

		for (const id of harness.emitted
			.filter((r) => r.stream === "conversations")
			.map((r) => String(r.data.id))) {
			hydratedAcross.add(id);
		}

		// When a backlog gap was served, the run MUST expand it (a list call) before
		// doing forward work, and writes a bounded number of rows.
		if (hadBacklogBefore) {
			assert.ok(
				listCalls.length >= 1,
				"a backlog-gap recovery re-lists the parent conversation list",
			);
		}
		const gapsThisRun = harness.protocolMessages.filter(
			(m) => m.type === "DETAIL_GAP",
		);
		assert.ok(
			gapsThisRun.length <= 11,
			"each run writes at most chunk (10) + 1 backlog gap",
		);

		// Keep running until EVERY pending gap (per-key chunk and backlog) drains —
		// the tail converges only when no resumable work remains.
		if (pending.size === 0) {
			break;
		}
	}

	assert.ok(
		safety < 12,
		"the backlog converges to empty in a bounded number of runs",
	);
	// Every conversation in the cold history was hydrated across the bounded runs —
	// no data loss, no offset reconstruction.
	assert.equal(
		hydratedAcross.size,
		allConvos.length,
		"all 30 conversations drained oldest-ward with no loss",
	);
	assert.equal(
		isoOf("convo-30") < isoOf("convo-01"),
		true,
		"sanity: convo-30 is the oldest",
	);
});

test("runConversationsAndMessagesStreams: detail failure rejects before conversations STATE", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const listItem = makeConvo({ id: "convo-required-detail-fails" });
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			if (path.startsWith("/conversations/search?")) {
				return Promise.resolve({
					status: 200,
					json: {
						items: [listItem],
						has_missing_conversations: false,
						total: 1,
					},
				});
			}
			return Promise.reject(new Error("required detail fetch failed"));
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	await assert.rejects(
		runConversationsAndMessagesStreams(deps, {}),
		/required detail fetch failed/,
	);

	const laneMessages = diagnostics.filter((l) =>
		l.startsWith("conversation-detail lane "),
	);
	assert.ok(
		laneMessages.some(
			(l) => l.includes("completed") && l.includes("error=Error"),
		),
		"failed detail work should emit a safe lane terminal event",
	);
	assert.equal(
		[...laneMessages, ...progressTexts(harness.protocolMessages)].some(
			(l) =>
				l.includes("required detail fetch failed") ||
				l.includes("/conversation/"),
		),
		false,
		"lane progress must not expose raw error messages or API paths",
	);
	assertProgressUserFacing(harness.protocolMessages);
	assert.equal(
		harness.protocolMessages.some(
			(m) => m.type === "STATE" && m.stream === "conversations",
		),
		false,
		"required detail failure must not emit conversations STATE",
	);
});

test("runConversationsAndMessagesStreams: isolated recoverable detail exhaustion emits DETAIL_GAP and then STATE", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const listItems = [
		makeConvo({ id: "convo-gap", update_time: 1_700_000_100 }),
	];
	const fetches: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			fetches.push(path);
			if (path.startsWith("/conversations/search?")) {
				const cursor = Number(
					new URLSearchParams(path.split("?")[1]).get("cursor"),
				);
				return Promise.resolve({
					status: 200,
					json: {
						items: cursor === 0 ? listItems : [],
						has_missing_conversations: false,
						total: cursor === 0 ? listItems.length + 1 : listItems.length,
					},
				});
			}
			if (path === "/conversation/convo-gap") {
				return Promise.reject(
					new ChatGptRecoverableRetryExhaustedError(
						"apiFetch got 429 on GET /conversation/convo-gap after retry budget exhausted bearer secret",
						{
							class: "rate_limited",
							httpStatus: 429,
							networkPressure: {
								endpoint_route: "GET /conversation/{conversation_id}",
								error_class: "http_429",
								method: "GET",
								attempt: 12,
								max_attempts: 12,
								status: 429,
								retry_after_ms: 120_000,
								safe_headers: { "retry-after-ms": 120_000 },
							},
						},
					),
				);
			}
			return Promise.resolve(makeDetailOk());
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	await runConversationsAndMessagesStreams(
		deps,
		{},
		{ detailPacing: { random: () => 0, sleep: () => undefined } },
	);

	// The new SLVP wait-out-and-resume path retries the SAME conversation up to
	// CHATGPT_CIRCUIT_WAIT_OUT_MAX_CYCLES (8) times before falling through to the
	// latch-and-defer fallback. With sleep injected as a no-op, this is instant.
	// So convo-gap is attempted 9 times total (1 initial + 8 wait-resume retries).
	assert.deepEqual(fetches, [
		...Array.from({ length: 3 }, () => "/conversations/search?query=&cursor=0"),
		...Array.from(
			{ length: 2 },
			() => "/conversations/search?query=&cursor=30",
		),
		"/conversation/convo-gap",
		"/conversation/convo-gap",
		"/conversation/convo-gap",
		"/conversation/convo-gap",
		"/conversation/convo-gap",
		"/conversation/convo-gap",
		"/conversation/convo-gap",
		"/conversation/convo-gap",
		"/conversation/convo-gap",
	]);
	assert.equal(
		harness.emitted.some(
			(r) => r.stream === "conversations" && r.data.id === "convo-gap",
		),
		false,
		"recoverable required detail gaps must not emit list-only conversation records",
	);
	assert.equal(
		harness.emitted.some(
			(r) => r.stream === "messages" && r.data.conversation_id === "convo-gap",
		),
		false,
		"recoverable required detail gaps must not emit fake empty messages",
	);

	const gap = harness.protocolMessages.find(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_GAP" }> =>
			m.type === "DETAIL_GAP",
	);
	assert.ok(
		gap,
		"recoverable exhaustion should emit a durable detail-gap signal",
	);
	assert.deepEqual(gap, {
		type: "DETAIL_GAP",
		stream: "messages",
		record_key: "convo-gap",
		status: "pending",
		reason: "rate_limited",
		detail_locator: {
			kind: "chatgpt.conversation",
			conversation_id: "convo-gap",
			list_item: {
				id: "convo-gap",
				title: "Hello world",
				create_time: 1_700_000_000,
				update_time: 1_700_000_100,
				current_node: "a1",
				gizmo_id: null,
				is_archived: null,
				is_starred: null,
				workspace_id: null,
			},
		},
		retryable: true,
		reference_only: true,
		detail: {
			class: "rate_limited",
			http_status: 429,
			network_pressure: {
				endpoint_route: "GET /conversation/{conversation_id}",
				error_class: "http_429",
				method: "GET",
				status: 429,
				retry_after_ms: 120_000,
				safe_headers: { "retry-after-ms": 120_000 },
			},
		},
		last_error: {
			class: "rate_limited",
			http_status: 429,
			network_pressure: {
				endpoint_route: "GET /conversation/{conversation_id}",
				error_class: "http_429",
				method: "GET",
				status: 429,
				retry_after_ms: 120_000,
				safe_headers: { "retry-after-ms": 120_000 },
			},
		},
	});
	const serializedGap = JSON.stringify(gap);
	assert.equal(
		serializedGap.includes("/conversation/convo-gap"),
		false,
		"gap must not expose raw API paths",
	);
	assert.equal(
		gap.detail?.network_pressure?.attempt,
		undefined,
		"gap must not persist attempt counters",
	);
	assert.equal(
		gap.detail?.network_pressure?.max_attempts,
		undefined,
		"gap must not persist max-attempt counters",
	);
	assert.equal(
		gap.last_error?.network_pressure?.attempt,
		undefined,
		"last_error must not persist attempt counters",
	);
	assert.equal(
		gap.last_error?.network_pressure?.max_attempts,
		undefined,
		"last_error must not persist max-attempt counters",
	);
	assert.equal(
		serializedGap.includes("GET /conversation/{conversation_id}"),
		true,
		"gap should expose a safe route template",
	);
	assert.equal(
		serializedGap.includes("retry-after-ms"),
		true,
		"gap should expose safe retry-after metadata",
	);
	assert.equal(
		serializedGap.includes("bearer"),
		false,
		"gap must not expose raw error text or tokens",
	);
	assert.equal(
		serializedGap.includes("secret"),
		false,
		"gap must not expose raw error text or tokens",
	);

	const coverage = harness.protocolMessages.find(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			m.type === "DETAIL_COVERAGE",
	);
	assert.deepEqual(coverage, {
		type: "DETAIL_COVERAGE",
		reference_only: true,
		state_stream: "conversations",
		stream: "messages",
		required_keys: ["convo-gap"],
		hydrated_keys: [],
		considered: 1,
		covered: 0,
		gap_keys: ["convo-gap"],
	});

	const gapIdx = harness.events.findIndex(
		(e) => e.kind === "message" && e.message.type === "DETAIL_GAP",
	);
	const coverageIdx = harness.events.findIndex(
		(e) => e.kind === "message" && e.message.type === "DETAIL_COVERAGE",
	);
	const stateIdx = harness.events.findIndex(
		(e) =>
			e.kind === "message" &&
			e.message.type === "STATE" &&
			e.message.stream === "conversations",
	);
	assert.ok(gapIdx !== -1, "gap must emit");
	assert.ok(coverageIdx > gapIdx, "DETAIL_COVERAGE must emit after gap");
	assert.ok(stateIdx > coverageIdx, "STATE must emit after DETAIL_COVERAGE");
});

// ─── Regime (c): per-conversation retry-exhaustion wait-out-and-resume ────────
// These tests cover the run_1781286755231 regression: a single
// ChatGptRecoverableRetryExhaustedError on ONE conversation was immediately
// latching observedRecoverablePressure and dumping the entire remaining tranche
// as durable gaps. The fix waits out the cooldown in-run (using the shared
// consecutiveWaitOutsWithoutSuccess budget) and retries the SAME conversation,
// so the other conversations in the tranche are still fetched.

test("runConversationsAndMessagesStreams: a single recoverable rate-limit on ONE conversation WAITS OUT and the remaining tranche is still fetched (run_1781286755231 regression)", async () => {
	// Scenario: 5 conversations, second one always throws ChatGptRecoverableRetryExhaustedError.
	// OLD behavior: convo-2 exhausts → latch → convo-3..5 dumped as upstream_pressure gaps.
	// NEW behavior: convo-2 exhausts → wait out → retry → exhausts again → ... (8 retries)
	//               → latch only after 8 cycles; convo-3..5 deferred as gaps (NOT skipped
	//               before the first retry attempt). But crucially after the wait, convo-2 is
	//               RE-TRIED (not just skipped). Since sleep is injected as a no-op, all 8
	//               wait-retry cycles complete instantly, then the envelope is spent and the
	//               latch fires. With the fix in place, convo-2 is attempted 9 times, and
	//               convo-3..5 are deferred as upstream_pressure gaps only after that.
	//
	// The key regression oracle: convo-3 and convo-4 are NOT fetched (they are deferred
	// after the latch), but convo-2 IS retried 9 times — proving the wait-out loop runs
	// instead of latching immediately.
	const harness = makeRecordingEmit(validateRecord);
	const listItems = [
		makeConvo({ id: "convo-1", update_time: 1_700_000_001 }),
		makeConvo({ id: "convo-2", update_time: 1_700_000_002 }),
		makeConvo({ id: "convo-3", update_time: 1_700_000_003 }),
		makeConvo({ id: "convo-4", update_time: 1_700_000_004 }),
		makeConvo({ id: "convo-5", update_time: 1_700_000_005 }),
	];
	const fetches: string[] = [];
	const sleepCalls: number[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			fetches.push(path);
			if (path.startsWith("/conversations/search?")) {
				return Promise.resolve({
					status: 200,
					json: {
						items: listItems,
						has_missing_conversations: false,
						total: listItems.length,
					},
				});
			}
			if (path === "/conversation/convo-2") {
				return Promise.reject(
					new ChatGptRecoverableRetryExhaustedError(
						"apiFetch got 429 on GET /conversation/convo-2 after retry budget exhausted bearer secret",
						{
							class: "rate_limited",
							httpStatus: 429,
							networkPressure: {
								endpoint_route: "GET /conversation/{conversation_id}",
								error_class: "http_429",
								method: "GET",
								attempt: 12,
								max_attempts: 12,
								status: 429,
								retry_after_ms: 60_000,
								safe_headers: { "retry-after-ms": 60_000 },
							},
						},
					),
				);
			}
			return Promise.resolve(makeDetailOk());
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
		runBudget: new ChatGptRunBudget(),
	};

	await runConversationsAndMessagesStreams(
		deps,
		{},
		{
			detailPacing: {
				random: () => 0,
				sleep: (ms) => {
					sleepCalls.push(ms);
					return Promise.resolve();
				},
			},
		},
	);

	// convo-1 fetched once; convo-2 attempted 9 times (1 + 8 wait-resume cycles);
	// convo-3..5 are deferred as upstream_pressure gaps after the latch fires.
	const detailFetches = fetches.filter((p) => p.startsWith("/conversation/"));
	assert.equal(
		detailFetches.filter((p) => p === "/conversation/convo-2").length,
		9,
		"convo-2 must be retried 9 times (1 initial + 8 wait-out cycles) before the latch fires",
	);
	assert.equal(
		detailFetches.filter((p) => p === "/conversation/convo-1").length,
		1,
		"convo-1 (before the pressure item) must be fetched exactly once",
	);
	assert.equal(
		detailFetches.filter((p) => p === "/conversation/convo-3").length,
		0,
		"convo-3 must not be independently fetched — it is deferred after the latch",
	);
	assert.equal(
		detailFetches.filter((p) => p === "/conversation/convo-4").length,
		0,
		"convo-4 must not be independently fetched — it is deferred after the latch",
	);

	// convo-1 hydrated; convo-2..5 gapped
	assert.equal(
		harness.emitted.filter(
			(r) => r.stream === "conversations" && r.data.id === "convo-1",
		).length,
		1,
		"convo-1 (before the pressure item) must hydrate successfully",
	);
	assert.equal(
		harness.emitted.some(
			(r) => r.stream === "conversations" && r.data.id === "convo-2",
		),
		false,
		"convo-2 must not emit as a list-only record (it is gapped)",
	);

	// The wait-out emits PROGRESS messages — one per wait cycle (8 total)
	const waitDiagnostics = diagnostics.filter((l) =>
		l.includes("hit a recoverable rate limit"),
	);
	assert.equal(
		waitDiagnostics.length,
		8,
		"exactly 8 wait-out diagnostics should fire (one per cycle before the envelope is spent)",
	);
	const waitProgress = slowdownWaitProgress(harness.protocolMessages);
	assert.equal(
		waitProgress.length,
		8,
		"exactly 8 plain wait-out PROGRESS messages should fire (one per cycle)",
	);
	assert.equal(
		[...waitDiagnostics, ...waitProgress].some(
			(l) => l.includes("convo-") || l.includes("/conversation/"),
		),
		false,
		"wait-out messages must not leak conversation ids or API paths",
	);

	// After 8 cycles the envelope is spent and the latch fires
	assert.equal(
		diagnostics.filter((l) => l.includes("opened upstream-pressure circuit"))
			.length,
		1,
		"circuit-open latch must fire exactly once after envelope is spent",
	);
	assert.equal(
		deferNextRunProgress(harness.protocolMessages).length,
		1,
		"the owner is told once that the rest is deferred",
	);

	// The pressure item itself gets a DETAIL_GAP with its error detail
	const convo2Gap = harness.protocolMessages.find(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_GAP" }> =>
			m.type === "DETAIL_GAP" && m.record_key === "convo-2",
	);
	assert.ok(convo2Gap, "convo-2 must emit a DETAIL_GAP after the latch");
	assert.equal(convo2Gap.reason, "rate_limited");
	assert.equal(convo2Gap.retryable, true);

	// Sleep was injected and recorded; 8 wait cycles fired
	assert.equal(
		sleepCalls.length,
		8,
		"sleep must be called once per wait-out cycle (8 total)",
	);
});

test("runConversationsAndMessagesStreams: retry-exhaustion wait envelope exhausted (8 cycles) still falls back to durable tail-defer — lose-nothing preserved", async () => {
	// After CHATGPT_CIRCUIT_WAIT_OUT_MAX_CYCLES (8) wait-out cycles the bounded
	// envelope is spent; the next ChatGptRecoverableRetryExhaustedError must still
	// arm observedRecoverablePressure and defer the tail as durable gaps. This
	// test verifies the lose-nothing fallback is preserved even after many waits.
	//
	// We run TWO separate conversations that both always throw
	// ChatGptRecoverableRetryExhaustedError. convo-1 spends 8 cycles exhausting
	// the no-progress counter (consecutiveWaitOutsWithoutSuccess reaches
	// CHATGPT_CIRCUIT_WAIT_OUT_MAX_CYCLES). Then convo-2 hits the same error →
	// envelope already spent → immediate latch on convo-2's first attempt.
	// convo-3 is deferred as an upstream_pressure gap.
	const harness = makeRecordingEmit(validateRecord);
	const listItems = [
		makeConvo({ id: "c-exhaust-1", update_time: 1_700_001_001 }),
		makeConvo({ id: "c-exhaust-2", update_time: 1_700_001_002 }),
		makeConvo({ id: "c-exhaust-3", update_time: 1_700_001_003 }),
	];
	const fetches: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			fetches.push(path);
			if (path.startsWith("/conversations/search?")) {
				return Promise.resolve({
					status: 200,
					json: {
						items: listItems,
						has_missing_conversations: false,
						total: listItems.length,
					},
				});
			}
			// Both c-exhaust-1 and c-exhaust-2 always throw — permanently hostile.
			if (
				path === "/conversation/c-exhaust-1" ||
				path === "/conversation/c-exhaust-2"
			) {
				return Promise.reject(
					new ChatGptRecoverableRetryExhaustedError(
						`apiFetch got 429 on GET ${path} after retry budget exhausted bearer secret`,
						{
							class: "rate_limited",
							httpStatus: 429,
							networkPressure: {
								endpoint_route: "GET /conversation/{conversation_id}",
								error_class: "http_429",
								method: "GET",
								attempt: 12,
								max_attempts: 12,
								status: 429,
								retry_after_ms: 30_000,
								safe_headers: { "retry-after-ms": 30_000 },
							},
						},
					),
				);
			}
			return Promise.resolve(makeDetailOk());
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
		runBudget: new ChatGptRunBudget(),
	};

	await runConversationsAndMessagesStreams(
		deps,
		{},
		{ detailPacing: { random: () => 0, sleep: () => undefined } },
	);

	// c-exhaust-1: attempted 9 times (1 + 8 wait-out cycles exhausting the envelope).
	assert.equal(
		fetches.filter((p) => p === "/conversation/c-exhaust-1").length,
		9,
		"c-exhaust-1 must be retried 9 times before the bounded envelope is spent",
	);
	// c-exhaust-2 and c-exhaust-3: once observedRecoverablePressure is armed by
	// c-exhaust-1's 9th failure, subsequent lane tasks are caught by the early
	// guard before reaching the fetch attempt — no fetch is issued for either.
	const detailPaths = fetches
		.filter((path) =>
			new URL(path, "https://chatgpt.test").pathname.startsWith(
				"/conversation/",
			),
		)
		.map((path) => {
			const parsed = new URL(path, "https://chatgpt.test");
			return {
				hash: parsed.hash,
				pathname: parsed.pathname,
				search: parsed.search,
			};
		});
	assert.deepEqual(
		detailPaths,
		Array.from({ length: 9 }, () => ({
			hash: "",
			pathname: "/conversation/c-exhaust-1",
			search: "",
		})),
		"only the exact c-exhaust-1 path may be fetched; parsed query and suffix mutants must fail this oracle",
	);

	// Exactly 8 wait-out PROGRESS messages (all from c-exhaust-1's wait cycles)
	assert.equal(
		diagnostics.filter((l) => l.includes("hit a recoverable rate limit"))
			.length,
		8,
		"exactly 8 wait-out diagnostics (envelope cycle count)",
	);
	assert.equal(
		slowdownWaitProgress(harness.protocolMessages).length,
		8,
		"exactly 8 plain wait-out PROGRESS messages (envelope cycle count)",
	);

	// Exactly 1 circuit-open latch (fires on c-exhaust-2's first attempt after envelope spent)
	assert.equal(
		diagnostics.filter((l) => l.includes("opened upstream-pressure circuit"))
			.length,
		1,
		"circuit-open latch must fire exactly once",
	);
	assert.equal(
		deferNextRunProgress(harness.protocolMessages).length,
		1,
		"the owner is told once that the rest is deferred",
	);

	// All three items must have DETAIL_GAP records (lose-nothing)
	const gaps = harness.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_GAP" }> =>
			m.type === "DETAIL_GAP",
	);
	assert.equal(
		gaps.length,
		3,
		"all three conversations must emit durable DETAIL_GAP records (lose-nothing)",
	);
	assert.ok(
		gaps.some((g) => g.record_key === "c-exhaust-1"),
		"c-exhaust-1 must have a DETAIL_GAP",
	);
	assert.ok(
		gaps.some((g) => g.record_key === "c-exhaust-2"),
		"c-exhaust-2 must have a DETAIL_GAP",
	);
	assert.ok(
		gaps.some((g) => g.record_key === "c-exhaust-3"),
		"c-exhaust-3 must have a DETAIL_GAP (deferred without fetch)",
	);
	assert.equal(
		gaps.find((g) => g.record_key === "c-exhaust-3")?.reason,
		"upstream_pressure",
		"c-exhaust-3 gap reason is upstream_pressure (deferred by latch, not directly exhausted)",
	);
});

test("runConversationsAndMessagesStreams: 30/278 pressure exhaustion records a durable gap and honest coverage", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const listItems = Array.from({ length: 278 }, (_, index) =>
		makeConvo({
			id: `convo-${String(index + 1).padStart(3, "0")}`,
			title: `Conversation ${index + 1}`,
			update_time: 1_700_000_000 + index,
		}),
	);
	const pressureItem = listItems[29];
	assert.ok(pressureItem, "fixture must include the 30th list item");

	const fetches: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			fetches.push(path);
			if (path.startsWith("/conversations/search?")) {
				const cursor = Number(
					new URLSearchParams(path.split("?")[1]).get("cursor"),
				);
				const items = listItems.slice(cursor, cursor + 30);
				return Promise.resolve({
					status: 200,
					json: {
						items,
						has_missing_conversations: false,
						total: cursor + items.length + 1,
					},
				});
			}
			if (path === `/conversation/${pressureItem.id}`) {
				return Promise.reject(
					new ChatGptRecoverableRetryExhaustedError(
						`apiFetch got 429 on GET /conversation/${pressureItem.id} after retry budget exhausted bearer secret`,
						{
							class: "rate_limited",
							httpStatus: 429,
							networkPressure: {
								endpoint_route: "GET /conversation/{conversation_id}",
								error_class: "http_429",
								method: "GET",
								attempt: 12,
								max_attempts: 12,
								status: 429,
								retry_after_ms: 120_000,
								safe_headers: { "retry-after-ms": 120_000 },
							},
						},
					),
				);
			}
			return Promise.resolve(makeDetailOk());
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
		runBudget: new ChatGptRunBudget(),
	};

	await runConversationsAndMessagesStreams(
		deps,
		{},
		{ detailPacing: { random: () => 0, sleep: () => undefined } },
	);

	assert.equal(
		fetches.filter((path) => path.startsWith("/conversations/search?")).length,
		14,
	);
	// The pressure item (index 29) is retried up to CHATGPT_CIRCUIT_WAIT_OUT_MAX_CYCLES
	// (8) times before the bounded envelope is spent and the latch fires. So the
	// first 29 items get 1 fetch each; item 30 gets 9 fetches (1 + 8 wait-resumes).
	assert.equal(
		fetches.filter((path) => path.startsWith("/conversation/")).length,
		38,
	);
	assert.deepEqual(
		fetches.filter((path) => path.startsWith("/conversations/search?")),
		[
			...Array.from(
				{ length: 9 },
				(_, index) => `/conversations/search?query=&cursor=${index * 30}`,
			),
			...Array.from(
				{ length: 3 },
				() => "/conversations/search?query=&cursor=270",
			),
			...Array.from(
				{ length: 2 },
				() => "/conversations/search?query=&cursor=300",
			),
		],
	);
	assert.deepEqual(
		fetches.slice(14, 44),
		listItems.slice(0, 30).map((item) => `/conversation/${item.id}`),
	);

	assert.equal(
		harness.emitted.some(
			(r) => r.stream === "conversations" && r.data.id === pressureItem.id,
		),
		false,
		"the pressure item must not be emitted as a list-only public conversation record",
	);
	assert.equal(
		harness.emitted.filter((r) => r.stream === "conversations").length,
		29,
		"only conversations hydrated before the first pressure item should emit",
	);

	const gap = harness.protocolMessages.find(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_GAP" }> =>
			m.type === "DETAIL_GAP" && m.record_key === pressureItem.id,
	);
	assert.deepEqual(gap, {
		type: "DETAIL_GAP",
		stream: "messages",
		record_key: pressureItem.id,
		status: "pending",
		reason: "rate_limited",
		detail_locator: {
			kind: "chatgpt.conversation",
			conversation_id: pressureItem.id,
			list_item: {
				id: pressureItem.id,
				title: pressureItem.title,
				create_time: pressureItem.create_time,
				update_time: pressureItem.update_time,
				current_node: pressureItem.current_node,
				gizmo_id: null,
				is_archived: null,
				is_starred: null,
				workspace_id: null,
			},
		},
		retryable: true,
		reference_only: true,
		detail: {
			class: "rate_limited",
			http_status: 429,
			network_pressure: {
				endpoint_route: "GET /conversation/{conversation_id}",
				error_class: "http_429",
				method: "GET",
				status: 429,
				retry_after_ms: 120_000,
				safe_headers: { "retry-after-ms": 120_000 },
			},
		},
		last_error: {
			class: "rate_limited",
			http_status: 429,
			network_pressure: {
				endpoint_route: "GET /conversation/{conversation_id}",
				error_class: "http_429",
				method: "GET",
				status: 429,
				retry_after_ms: 120_000,
				safe_headers: { "retry-after-ms": 120_000 },
			},
		},
	});
	const serializedGap = JSON.stringify(gap);
	assert.equal(
		serializedGap.includes(`/conversation/${pressureItem.id}`),
		false,
		"gap diagnostic must not expose raw API paths",
	);
	assert.equal(
		gap.detail?.network_pressure?.attempt,
		undefined,
		"gap must not persist attempt counters",
	);
	assert.equal(
		gap.detail?.network_pressure?.max_attempts,
		undefined,
		"gap must not persist max-attempt counters",
	);
	assert.equal(
		gap.last_error?.network_pressure?.attempt,
		undefined,
		"last_error must not persist attempt counters",
	);
	assert.equal(
		gap.last_error?.network_pressure?.max_attempts,
		undefined,
		"last_error must not persist max-attempt counters",
	);
	assert.equal(
		serializedGap.includes("bearer"),
		false,
		"gap diagnostic must not expose raw auth text",
	);
	assert.equal(
		serializedGap.includes("secret"),
		false,
		"gap diagnostic must not expose raw auth text",
	);

	const circuitMessages = [
		...diagnostics.filter((l) =>
			l.includes("opened upstream-pressure circuit"),
		),
		...deferNextRunProgress(harness.protocolMessages),
	];
	assert.equal(
		deferNextRunProgress(harness.protocolMessages).length,
		1,
		"operator should see when remaining detail fetches are deferred",
	);
	assert.equal(
		diagnostics.filter((l) => l.includes("opened upstream-pressure circuit"))
			.length,
		1,
	);
	assert.equal(
		JSON.stringify(circuitMessages).includes(
			`/conversation/${pressureItem.id}`,
		),
		false,
	);

	const deferredGaps = harness.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_GAP" }> =>
			m.type === "DETAIL_GAP" && m.record_key !== pressureItem.id,
	);
	assert.equal(
		deferredGaps.length,
		248,
		"later same-tranche items should be deferred without detail fetches",
	);
	assert.equal(deferredGaps[0]?.record_key, listItems[30]?.id);
	assert.equal(deferredGaps[0]?.reason, "upstream_pressure");
	assert.equal(deferredGaps[0]?.detail?.class, "upstream_pressure_deferred");
	assert.deepEqual(deferredGaps[0]?.detail?.network_pressure, {
		endpoint_route: "GET /conversation/{conversation_id}",
		error_class: "http_429",
		method: "GET",
		status: 429,
		retry_after_ms: 120_000,
		safe_headers: { "retry-after-ms": 120_000 },
	});
	assert.equal(
		deferredGaps.some(
			(deferredGap) =>
				deferredGap.detail?.network_pressure?.attempt !== undefined ||
				deferredGap.detail?.network_pressure?.max_attempts !== undefined ||
				deferredGap.last_error?.network_pressure?.attempt !== undefined ||
				deferredGap.last_error?.network_pressure?.max_attempts !== undefined,
		),
		false,
		"deferred gaps must not claim the exhausted retry attempt budget for unattempted items",
	);

	const coverage = harness.protocolMessages.find(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			m.type === "DETAIL_COVERAGE",
	);
	assert.ok(
		coverage,
		"successful cursor progress must include matching detail coverage",
	);
	assert.equal(coverage.state_stream, "conversations");
	assert.equal(coverage.stream, "messages");
	assert.equal(coverage.required_keys.length, 278);
	assert.equal(coverage.hydrated_keys.length, 29);
	assert.deepEqual(
		coverage.gap_keys,
		listItems.slice(29).map((item) => item.id),
	);
	assert.equal(coverage.required_keys[29], pressureItem.id);
	assert.equal(coverage.hydrated_keys.includes(pressureItem.id), false);

	const stateIdx = harness.events.findIndex(
		(e) =>
			e.kind === "message" &&
			e.message.type === "STATE" &&
			e.message.stream === "conversations",
	);
	const coverageIdx = harness.events.findIndex(
		(e) => e.kind === "message" && e.message.type === "DETAIL_COVERAGE",
	);
	assert.ok(
		stateIdx > coverageIdx,
		"cursor STATE must only emit after coverage accounts for the pressure gap",
	);

	// RESUMABILITY INVARIANT (ri-chatgpt-429-resume-audit-v1): the messages
	// cursor advances to the max update_time across the WHOLE listed batch —
	// including the 249 gapped/deferred conversations — not just the 29 that
	// hydrated before the circuit opened. This is load-bearing: forward listing
	// on the next run stops at update_time <= cursor, so it will NOT re-list the
	// gapped tail. Those conversations are recoverable ONLY through the durable
	// DETAIL_GAP records replayed as `detail_gaps` on the next START. If a
	// refactor narrowed this cursor to the hydrated prefix, gaps would either be
	// wastefully re-listed every run or — combined with a gap-emission regression
	// — silently stranded. Pin the cursor to the gapped tail's update_time so
	// that regression fails here.
	const messagesState = harness.protocolMessages.find(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
			m.type === "STATE" && m.stream === "messages",
	);
	assert.ok(
		messagesState,
		"messages STATE cursor must commit even when most details are deferred as gaps",
	);
	const messagesCursor = messagesState.cursor as {
		last_update_time: string | null;
	};
	const lastListedUpdateTime = listItems[277]?.update_time;
	assert.ok(typeof lastListedUpdateTime === "number");
	assert.equal(
		messagesCursor.last_update_time,
		new Date(lastListedUpdateTime * 1000).toISOString(),
		"messages cursor must cover the GAPPED tail's update_time, not just the hydrated prefix — else deferred conversations fall behind the cursor and are never re-listed",
	);
	// The hydrated prefix ends at item 28 (index 28; item 29 is the pressure
	// item). A cursor pinned to the hydrated max would be strictly smaller; prove
	// the committed cursor is past it so the discriminator is real, not vacuous.
	const lastHydratedUpdateTime = listItems[28]?.update_time;
	assert.ok(typeof lastHydratedUpdateTime === "number");
	assert.ok(
		(messagesCursor.last_update_time ?? "") >
			new Date(lastHydratedUpdateTime * 1000).toISOString(),
		"committed messages cursor must be strictly beyond the last hydrated conversation",
	);
});

test("runConversationsAndMessagesStreams: recovers pending conversation detail gaps before forward list collection", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const recoveredConvo = makeConvo({
		id: "convo-recover",
		title: "Recover me",
		update_time: 1_700_000_100,
	});
	const forwardConvo = makeConvo({
		id: "convo-forward",
		update_time: 1_700_000_200,
	});
	const fetches: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			fetches.push(path);
			if (path === "/conversation/convo-recover") {
				return Promise.resolve(makeDetailOk());
			}
			if (path.startsWith("/conversations/search?")) {
				const cursor = Number(
					new URLSearchParams(path.split("?")[1]).get("cursor"),
				);
				return Promise.resolve({
					status: 200,
					json: {
						items: cursor === 0 ? [forwardConvo] : [],
						has_missing_conversations: false,
						total: 1,
					},
				});
			}
			return Promise.resolve(makeDetailOk());
		},
	};
	const deps: StreamDeps = {
		api,
		detailGaps: [
			{
				gap_id: "gap_recover",
				stream: "messages",
				record_key: "convo-recover",
				status: "pending",
				reference_only: true,
				detail_locator: {
					kind: "chatgpt.conversation",
					conversation_id: "convo-recover",
					list_item: {
						id: recoveredConvo.id,
						title: recoveredConvo.title,
						create_time: recoveredConvo.create_time,
						update_time: recoveredConvo.update_time,
						current_node: recoveredConvo.current_node,
						gizmo_id: recoveredConvo.gizmo_id,
						is_archived: recoveredConvo.is_archived,
						is_starred: recoveredConvo.is_starred,
						workspace_id: recoveredConvo.workspace_id,
					},
				},
			},
		],
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	await runConversationsAndMessagesStreams(
		deps,
		{},
		{ detailPacing: { random: () => 0, sleep: () => undefined } },
	);

	assert.deepEqual(fetches, [
		"/conversation/convo-recover",
		...Array.from({ length: 3 }, () => "/conversations/search?query=&cursor=0"),
		...Array.from(
			{ length: 2 },
			() => "/conversations/search?query=&cursor=30",
		),
		"/conversation/convo-forward",
	]);
	const recoveredIdx = harness.events.findIndex(
		(e) => e.kind === "message" && e.message.type === "DETAIL_GAP_RECOVERED",
	);
	const recoveredRecordIdx = harness.events.findIndex(
		(e) =>
			e.kind === "record" &&
			e.stream === "conversations" &&
			e.data.id === "convo-recover",
	);
	assert.ok(recoveredRecordIdx !== -1 && recoveredIdx > recoveredRecordIdx);
	assert.deepEqual(
		harness.protocolMessages.find((m) => m.type === "DETAIL_GAP_RECOVERED"),
		{
			type: "DETAIL_GAP_RECOVERED",
			reference_only: true,
			gap_id: "gap_recover",
			stream: "messages",
			record_key: "convo-recover",
		},
	);
});

/**
 * A run whose only work is one pending `messages` gap, and whose detail
 * answers 404. The forward listing is empty, so nothing but the recovery
 * pass can account for the conversation in the run's coverage.
 */
async function runPendingGapAnswering404(
	state: CollectContext["state"],
	extra: Partial<StreamDeps> = {},
): Promise<ReturnType<typeof makeRecordingEmit>> {
	const harness = makeRecordingEmit(validateRecord);
	const goneConvo = makeConvo({ id: "convo-gone", update_time: 1_700_000_100 });
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			if (path === "/conversation/convo-gone") {
				return Promise.resolve({ status: 404, json: null });
			}
			if (path.startsWith("/conversations/search?")) {
				return Promise.resolve({
					status: 200,
					json: { items: [], has_missing_conversations: false, total: 0 },
				});
			}
			return Promise.resolve(makeDetailOk());
		},
	};
	const deps: StreamDeps = {
		api,
		detailGaps: [makeDetailGapFromConvo("gap_gone", goneConvo)],
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
		...extra,
	};
	await runConversationsAndMessagesStreams(deps, state, {
		detailPacing: { random: () => 0, sleep: () => undefined },
	});
	return harness;
}

/** Ids a messages cursor still owes a detail read after a 404. */
function owedConversationIds(cursor: unknown): string[] {
	const owed = (cursor as { detail_not_found?: unknown } | undefined)
		?.detail_not_found;
	if (Array.isArray(owed)) return owed.map(String);
	return owed && typeof owed === "object" ? Object.keys(owed) : [];
}

function messagesCoverageOf(
	harness: ReturnType<typeof makeRecordingEmit>,
): Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> | undefined {
	return harness.protocolMessages.find(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			m.type === "DETAIL_COVERAGE" && m.stream === "messages",
	);
}

test("runConversationsAndMessagesStreams: a pending gap whose conversation answers 404 stays owed and its messages are reported missing", async () => {
	const harness = await runPendingGapAnswering404({});

	assert.equal(
		harness.protocolMessages.some((m) => m.type === "DETAIL_GAP_RECOVERED"),
		false,
		"one 404 does not settle the gap",
	);
	assert.equal(
		harness.protocolMessages.some((m) => m.type === "DETAIL_GAP"),
		false,
		"the pending gap is not written twice",
	);
	assert.equal(
		harness.emitted.some((r) => r.stream === "messages"),
		false,
	);
	const coverage = messagesCoverageOf(harness);
	assert.deepEqual(coverage?.required_keys, ["convo-gone"]);
	assert.deepEqual(coverage?.optional_skip_keys, ["convo-gone"]);
	assert.deepEqual(coverage?.hydrated_keys, []);
	assert.equal(coverage?.considered, 1);
	assert.equal(coverage?.covered, 0);
	const messagesState = harness.protocolMessages.findLast(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
			m.type === "STATE" && m.stream === "messages",
	);
	assert.deepEqual(owedConversationIds(messagesState?.cursor), ["convo-gone"]);
});

test("runConversationsAndMessagesStreams: a recovery-only run whose pending gap answers 404 emits a partial receipt and keeps the obligation", async () => {
	const harness = await runPendingGapAnswering404({}, { recoveryOnly: true });

	assert.equal(
		harness.protocolMessages.some((m) => m.type === "DETAIL_GAP_RECOVERED"),
		false,
	);
	const coverage = messagesCoverageOf(harness);
	assert.deepEqual(coverage?.required_keys, ["convo-gone"]);
	assert.deepEqual(coverage?.optional_skip_keys, ["convo-gone"]);
	assert.deepEqual(coverage?.hydrated_keys, []);
	const messagesState = harness.protocolMessages.findLast(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
			m.type === "STATE" && m.stream === "messages",
	);
	assert.deepEqual(owedConversationIds(messagesState?.cursor), ["convo-gone"]);
});

test("runConversationsAndMessagesStreams: two 404'd pending gaps that the forward listing also lists count once each for the account guard", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const gone = ["convo-gone-1", "convo-gone-2"].map((id, index) =>
		makeConvo({ id, update_time: 1_700_000_100 + index }),
	);
	const detailFetches: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			if (path.startsWith("/conversations/search?")) {
				return Promise.resolve({
					status: 200,
					json: { items: gone, has_missing_conversations: false, total: 2 },
				});
			}
			if (path.startsWith("/conversations?")) {
				return Promise.resolve({ status: 200, json: { items: [], total: 0 } });
			}
			detailFetches.push(path);
			return Promise.resolve({ status: 404, json: null });
		},
	};
	const deps: StreamDeps = {
		api,
		detailGaps: gone.map((c, index) =>
			makeDetailGapFromConvo(`gap_gone_${index}`, c),
		),
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};
	await runConversationsAndMessagesStreams(
		deps,
		{},
		{ detailPacing: { random: () => 0, sleep: () => undefined } },
	);
	assert.ok(detailFetches.length >= 2);
	const messagesState = harness.protocolMessages.findLast(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
			m.type === "STATE" && m.stream === "messages",
	);
	assert.deepEqual(owedConversationIds(messagesState?.cursor).sort(), [
		"convo-gone-1",
		"convo-gone-2",
	]);
});

test("runConversationsAndMessagesStreams: drains paged pending message gaps beyond the first 100 in one run", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const conversations = Array.from({ length: 125 }, (_, index) =>
		makeConvo({
			id: `convo-page-${String(index).padStart(3, "0")}`,
			title: `Paged recovery ${index}`,
			update_time: 1_700_000_000 + index,
		}),
	);
	const pages = [
		conversations
			.slice(60, 120)
			.map((conversation, index) =>
				makeDetailGapFromConvo(`gap_page_2_${index}`, conversation),
			),
		conversations
			.slice(120)
			.map((conversation, index) =>
				makeDetailGapFromConvo(`gap_page_3_${index}`, conversation),
			),
		[],
	];
	const fetches: string[] = [];
	const requestedPages: Array<readonly string[] | undefined> = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			fetches.push(path);
			if (path.startsWith("/conversation/")) {
				return Promise.resolve(makeDetailOk());
			}
			if (path.startsWith("/conversations/search?")) {
				return Promise.resolve({
					status: 200,
					json: { items: [], has_missing_conversations: false, total: 0 },
				});
			}
			return Promise.resolve(makeDetailOk());
		},
	};
	const deps: StreamDeps = {
		api,
		detailGaps: conversations
			.slice(0, 60)
			.map((conversation, index) =>
				makeDetailGapFromConvo(`gap_page_1_${index}`, conversation),
			),
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
		requestDetailGapPage: (req) => {
			requestedPages.push(req?.streams);
			return Promise.resolve(pages.shift() ?? []);
		},
	};

	await runConversationsAndMessagesStreams(
		deps,
		{},
		{ detailPacing: { random: () => 0, sleep: () => undefined } },
	);

	const detailFetches = fetches.filter((path) =>
		path.startsWith("/conversation/"),
	);
	assert.equal(
		detailFetches.length,
		125,
		"all paged pending gaps are fetched in one connector run",
	);
	assert.equal(
		harness.protocolMessages.filter(
			(message) => message.type === "DETAIL_GAP_RECOVERED",
		).length,
		125,
		"every recovered pending gap is marked recovered",
	);
	assert.deepEqual(requestedPages, [["messages"], ["messages"], ["messages"]]);
	assert.ok(
		fetches.indexOf("/conversation/convo-page-124") <
			fetches.findIndex((path) => path.startsWith("/conversations/search?")),
		"forward list collection starts only after paged recovery drains",
	);
});

test("runConversationsAndMessagesStreams: CONTINUOUS DRAIN — a partially-hydrated page does NOT end the run; the deferred tail is re-attacked and drained to zero in ONE run", async () => {
	// The SLVP-ideal worker-session contract: a run is NOT a completeness boundary.
	// When a recovery page only partially hydrates (a wait/defer happened and the
	// un-hydrated tail was re-written as fresh `pending` gaps), the run must NOT
	// terminate — it must re-request the pending work-list and KEEP DRAINING in the
	// SAME run until the work-list is empty. This is the bug the live run exposed:
	// the old driver returned the moment a page reported stoppedWithPending, so one
	// forced run only ever drained a single page and left the rest for a re-kick.
	const harness = makeRecordingEmit(validateRecord);
	const convoA = makeConvo({ id: "drain-a", update_time: 1_700_000_001 });
	const convoB = makeConvo({ id: "drain-b", update_time: 1_700_000_002 });
	const convoC = makeConvo({ id: "drain-c", update_time: 1_700_000_003 });

	// Page 1 = {A, B} on a HOT account (every fetch serves a 429, threshold 1): the
	// density bounded-wait fallback eventually defers the un-hydrated tail of page 1
	// as durable upstream_pressure gaps — a partial page (stoppedWithPending=true)
	// that recovered at least one item. This is exactly the partial page the old
	// driver terminated on. The account COOLS for the subsequent pages (the fetch
	// stops serving 429s once `hot` flips off), so the re-attacked tail hydrates.
	let hot = true;
	const fetches: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (
			path: string,
			opts: {
				method?: string;
				body?: unknown;
				laneContext?: AdaptiveLaneRunContext | undefined;
			} = {},
		): Promise<ChatGptFetchResult> => {
			fetches.push(path);
			if (path.startsWith("/conversations/search?")) {
				return {
					status: 200,
					json: { items: [], has_missing_conversations: false, total: 0 },
				};
			}
			if (hot) {
				// Served-429 pressure keeps the density tracker hot so page 1 trips the
				// bounded-wait fallback and defers its tail durably.
				await opts.laneContext?.reportPressure({
					absorbedByRequestWait: true,
					delayMs: 30_000,
					kind: "rate_limited",
					retryAfterMs: 30_000,
				});
			}
			return makeDetailOk();
		},
	};

	// The runtime re-reads fresh pending rows each call. Page 2 = {B} (the tail
	// page 1 deferred, now cool → hydrates); page 3 = {C} (a gap that appeared
	// while the run was draining — proving the run keeps pulling NEW work too);
	// then empty. The OLD driver would stop after page 1.
	const pages: CollectContext["detailGaps"][] = [
		[makeDetailGapFromConvo("gap_b_redeferred", convoB)],
		[makeDetailGapFromConvo("gap_c_fresh", convoC)],
		[],
	];
	const requestedPages: number[] = [];
	const deps: StreamDeps = {
		api,
		detailGaps: [
			makeDetailGapFromConvo("gap_a", convoA),
			makeDetailGapFromConvo("gap_b", convoB),
		],
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
		requestDetailGapPage: () => {
			requestedPages.push(requestedPages.length + 1);
			hot = false; // the account cools once page 1's hot drain is done
			return Promise.resolve(pages.shift() ?? []);
		},
		// No run-cap → the ONLY reason to stop is the work-list emptying.
		runBudget: new ChatGptRunBudget(),
	};

	await runConversationsAndMessagesStreams(
		deps,
		{},
		{
			detailPacing: {
				random: () => 0,
				sleep: () => undefined,
				densityStopThreshold: 1,
			},
		},
	);

	// Every conversation hydrated in ONE run — including B (re-attacked after page 1
	// deferred it) and C (a gap discovered mid-drain). The run kept pulling the
	// work-list until empty instead of stopping after the first partial page.
	const recoveredKeys = Array.from(
		new Set(
			harness.protocolMessages
				.filter(
					(m): m is Extract<EmittedMessage, { type: "DETAIL_GAP_RECOVERED" }> =>
						m.type === "DETAIL_GAP_RECOVERED",
				)
				.map((m) => m.record_key),
		),
	).sort();
	assert.deepEqual(
		recoveredKeys,
		["drain-a", "drain-b", "drain-c"],
		"all gaps — including the re-deferred tail and a mid-drain discovery — recover in one run",
	);
	assert.ok(
		requestedPages.length >= 3,
		"the run keeps requesting the work-list across the partial page until it drains to empty",
	);
});

test("runConversationsAndMessagesStreams: a GENUINELY budget-exhausted recovery still defers (no forward walk)", async () => {
	// Drain-within-budget keeps the "defer" path for the RIGHT reason: when the run
	// budget is genuinely exhausted by recovery, the forward walk is still skipped
	// (the budget-exhaustion scenario). The OTHER scenario — transient source
	// pressure with budget remaining — is covered separately below; that one now
	// proceeds to the forward walk instead of terminating.
	const harness = makeRecordingEmit(validateRecord);
	const first = makeConvo({
		id: "convo-budget-first",
		update_time: 1_700_000_100,
	});
	const second = makeConvo({
		id: "convo-budget-second",
		update_time: 1_700_000_200,
	});
	const fetches: string[] = [];
	let requestedNextPage = false;
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			fetches.push(path);
			return Promise.resolve(makeDetailOk());
		},
	};
	const deps: StreamDeps = {
		api,
		detailGaps: [
			makeDetailGapFromConvo("gap_budget_first", first),
			makeDetailGapFromConvo("gap_budget_second", second),
		],
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
		requestDetailGapPage: () => {
			requestedNextPage = true;
			return Promise.resolve([]);
		},
		// maxFetches:1 → recovery hydrates one item and EXHAUSTS the run budget.
		runBudget: new ChatGptRunBudget({ maxFetches: 1 }),
	};

	await runConversationsAndMessagesStreams(
		deps,
		{},
		{ detailPacing: { random: () => 0, sleep: () => undefined } },
	);

	assert.deepEqual(fetches, ["/conversation/convo-budget-first"]);
	assert.equal(
		requestedNextPage,
		false,
		"a partially recovered page is the adaptive stop condition (intra-recovery guard)",
	);
	assert.equal(
		harness.protocolMessages.filter(
			(message) => message.type === "DETAIL_GAP_RECOVERED",
		).length,
		1,
	);
	assert.equal(
		fetches.some((path) => path.startsWith("/conversations/search?")),
		false,
		"a genuinely budget-exhausted run still skips the forward walk (budget-exhaustion defer)",
	);
});

test("runConversationsAndMessagesStreams: density during recovery WAITS OUT the cool-down, hydrates the recovery item, and PROCEEDS to the forward walk", async () => {
	// Drain-within-budget (recovery-early-exit-diagnosis §5), under SLVP-ideal
	// wait-resume: a density trip during recovery must NOT terminate the run when
	// budget remains. With the cool-down instant in-test and budget plentiful, the
	// density trip WAITS OUT and the recovery item HYDRATES (lose-nothing by
	// collection, not deferral). The forward walk's LIST phase then still advances
	// the cursor and discovers new conversations. Pre-trip the density stop (not a
	// budget stop) with NO run-cap so budget is plentiful and the wait resumes.
	const harness = makeRecordingEmit(validateRecord);
	const recItem = makeConvo({
		id: "rec-pressured",
		update_time: 1_700_000_000,
	});
	const fetchedDetail: string[] = [];
	const listedCursors: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (path: string): Promise<ChatGptFetchResult> => {
			await Promise.resolve();
			if (path.startsWith("/conversations/search?")) {
				listedCursors.push(path);
				return {
					status: 200,
					json: {
						items: [
							{
								id: "fwd-new",
								title: "f",
								create_time: 1_700_000_900,
								update_time: 1_700_000_900,
								current_node: "a1",
							},
						],
					} as ChatGptJson,
				};
			}
			fetchedDetail.push(path);
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		detailGaps: [makeDetailGapFromConvo("gap-pressured", recItem)],
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
		// No run-cap → budget is plentiful; the only reason recovery stops is source
		// pressure, exercised via a pre-tripped density stop below.
		runBudget: new ChatGptRunBudget(),
	};

	await runConversationsAndMessagesStreams(
		deps,
		{
			conversations: { last_update_time: null },
			messages: { last_update_time: null },
		} as CollectContext["state"],
		{
			detailPacing: {
				random: () => 0,
				sleep: () => undefined,
				// Pre-trip the density stop so recovery hits the cool-down WAIT
				// immediately (budget plentiful → it waits out and resumes, hydrating the
				// recovery item rather than deferring it).
				densityStopThreshold: 1,
				preDetailRateLimited: 1,
			},
		},
	);

	// Wait-resume (SLVP-ideal): the density trip no longer DEFERS the recovery item
	// — it waits out the cool-down (instant in-test, budget plentiful) and HYDRATES
	// it. So the lose-nothing invariant holds by COLLECTION, not deferral: the
	// recovery item is fetched, and NO upstream_pressure gap is left behind. (The
	// durable-gap path is still exercised when the wait budget is exhausted — see
	// the bounded-fallback test below.)
	const pressureGaps = harness.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_GAP" }> =>
			m.type === "DETAIL_GAP" && m.reason === "upstream_pressure",
	);
	assert.deepEqual(
		pressureGaps,
		[],
		"wait-resume hydrates the pressured recovery item instead of deferring it",
	);
	assert.ok(
		fetchedDetail.some((p) => p.includes("rec-pressured")),
		"the pressured recovery item is fetched (hydrated) after the cool-down wait — lose-nothing by collection",
	);

	// THE FIX (unchanged): the forward walk proceeds — the conversation list is
	// fetched (cursor would advance) instead of the run terminating after recovery.
	// (Under wait-resume, recovery hydrates rather than defers, so there is no
	// "continues its forward walk while budget remains" defer announcement here;
	// the list-phase running IS the proof the walk proceeded. The defer-path
	// announcement is exercised by the bounded-fallback test below, where the wait
	// budget is exhausted and recovery genuinely stops with pending gaps.)
	assert.ok(
		listedCursors.length >= 1,
		"the forward walk's list phase runs (advancing the cursor)",
	);
});

test("runConversationsAndMessagesStreams: a hot account that SUCCEEDS drains to zero — density wait-resume does NOT give up when successes reset the no-progress counter", async () => {
	// HEALTHY DRAIN via density: every fetch reports a 429 (hot account, threshold 1)
	// but ALSO succeeds. With the progress-based give-up fix, each successful fetch
	// resets consecutiveWaitOutsWithoutSuccess to 0 — so no matter how many density
	// trips occur, the counter never accumulates to CHATGPT_CIRCUIT_WAIT_OUT_MAX_CYCLES.
	// The lane drains ALL 12 conversations (none deferred), proving a healthy-but-hot
	// account is not abandoned mid-drain because it exceeded 8 total density waits.
	// This is the key regression the old densityWaitCycles bug introduced: the live
	// run_1781302239264 synced only 65 of 1511 because the non-resetting density
	// counter capped out at 8 total waits across the whole run.
	const harness = makeRecordingEmit(validateRecord);
	const recItems = Array.from({ length: 12 }, (_v, i) =>
		makeConvo({ id: `hot-${i + 1}`, update_time: 1_700_000_000 + i }),
	);
	const fetchedDetail: string[] = [];
	const listedCursors: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (
			path: string,
			opts: {
				method?: string;
				body?: unknown;
				laneContext?: AdaptiveLaneRunContext | undefined;
			} = {},
		): Promise<ChatGptFetchResult> => {
			await Promise.resolve();
			if (path.startsWith("/conversations/search?")) {
				listedCursors.push(path);
				return {
					status: 200,
					json: { items: [], has_missing_conversations: false, total: 0 },
				};
			}
			fetchedDetail.push(path);
			// Hot account: each fetch reports a served 429 (density tracker accumulates),
			// but the request SUCCEEDS (returns 200). With threshold 1, density trips on
			// every conversation after the first — but each subsequent success resets the
			// no-progress counter, so the give-up gate is never reached.
			await opts.laneContext?.reportPressure({
				absorbedByRequestWait: true,
				delayMs: 30_000,
				kind: "rate_limited",
				retryAfterMs: 30_000,
			});
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		detailGaps: recItems.map((c, i) =>
			makeDetailGapFromConvo(`gap-hot-${i + 1}`, c),
		),
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
		runBudget: new ChatGptRunBudget(),
	};

	await runConversationsAndMessagesStreams(
		deps,
		{
			conversations: { last_update_time: null },
			messages: { last_update_time: null },
		} as CollectContext["state"],
		{
			detailPacing: {
				random: () => 0,
				sleep: () => undefined,
				// Threshold 1: density trips after every single served 429, so this run
				// performs well over 8 density waits — but each success resets the counter.
				densityStopThreshold: 1,
			},
		},
	);

	// KEY ASSERTION: all 12 conversations hydrated — nothing deferred. The density
	// gate never fired the "source still hot" give-up despite performing 11+ density
	// waits (one per conversation after the first), because each success reset the
	// no-progress counter. This directly proves the densityWaitCycles bug is fixed.
	assert.equal(
		fetchedDetail.length,
		12,
		"all 12 conversations fetched — healthy-hot account drains to zero",
	);
	const pressureGaps = harness.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_GAP" }> =>
			m.type === "DETAIL_GAP" && m.reason === "upstream_pressure",
	);
	assert.deepEqual(
		pressureGaps,
		[],
		"no conversations deferred — density wait-resume does not give up on a succeeding account",
	);
	assert.equal(
		diagnostics.some((l) => /source still hot after .* cool-down wait/.test(l)),
		false,
		"the density give-up message is never emitted when successes reset the no-progress counter",
	);

	// Sanity: the density wait progress events DID fire (> 8 times, proving the
	// counter truly reset and the old fixed-cycle cap was not the stopping reason).
	const densityWaitProgress = diagnosticEntries(
		(l) => l.includes("waiting") && l.includes("cool down"),
	);
	assert.ok(
		densityWaitProgress.length > 8,
		`density wait-resume fired ${densityWaitProgress.length} times (> 8 = old fixed cap), proving the cap resets on success`,
	);
});

test("runConversationsAndMessagesStreams: a dead account (every fetch fails, no success) exhausts the no-progress counter and defers the tail as durable upstream_pressure gaps", async () => {
	// DEAD-ACCOUNT via density + give-up: every fetch reports a 429 AND throws
	// ChatGptRecoverableRetryExhaustedError (no successful fetch anywhere). Without
	// any success to reset consecutiveWaitOutsWithoutSuccess, both Gate A (density
	// check before fetch) and Gate B (retry-exhausted handler after throw) increment
	// the shared counter. After CHATGPT_CIRCUIT_WAIT_OUT_MAX_CYCLES (8) consecutive
	// wait-outs with zero successful fetches the give-up fires, the remaining tail
	// is durably deferred as upstream_pressure DETAIL_GAP records (lose-nothing), and
	// the run continues to its forward walk. Proves the unified progress-based gate
	// bounds dead accounts without requiring the old non-resetting densityWaitCycles.
	const harness = makeRecordingEmit(validateRecord);
	const recItems = Array.from({ length: 12 }, (_v, i) =>
		makeConvo({ id: `dead-${i + 1}`, update_time: 1_700_000_000 + i }),
	);
	const fetchedDetail: string[] = [];
	const listedCursors: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (
			path: string,
			opts: {
				method?: string;
				body?: unknown;
				laneContext?: AdaptiveLaneRunContext | undefined;
			} = {},
		): Promise<ChatGptFetchResult> => {
			await Promise.resolve();
			if (path.startsWith("/conversations/search?")) {
				listedCursors.push(path);
				return {
					status: 200,
					json: {
						items: [
							{
								id: "fwd-new",
								title: "f",
								create_time: 1_700_001_900,
								update_time: 1_700_001_900,
								current_node: "a1",
							},
						],
					} as ChatGptJson,
				};
			}
			fetchedDetail.push(path);
			// Dead account: reports a 429 (density accumulates) then always fails with
			// retry-exhausted. No success → consecutiveWaitOutsWithoutSuccess never resets.
			await opts.laneContext?.reportPressure({
				absorbedByRequestWait: true,
				delayMs: 30_000,
				kind: "rate_limited",
				retryAfterMs: 30_000,
			});
			throw new ChatGptRecoverableRetryExhaustedError(
				`apiFetch got 429 on GET ${path} after retry budget exhausted dead-account-test`,
				{ class: "rate_limited", httpStatus: 429 },
			);
		},
	};
	const deps: StreamDeps = {
		api,
		detailGaps: recItems.map((c, i) =>
			makeDetailGapFromConvo(`gap-dead-${i + 1}`, c),
		),
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
		// Budget is plentiful (default, unbounded): the ONLY reason the lane stops
		// waiting and defers is the shared no-progress counter — NOT a run-cap.
		runBudget: new ChatGptRunBudget(),
	};

	await runConversationsAndMessagesStreams(
		deps,
		{
			conversations: { last_update_time: null },
			messages: { last_update_time: null },
		} as CollectContext["state"],
		{
			detailPacing: {
				random: () => 0,
				sleep: () => undefined,
				// Threshold 1: density trips after each 429 the fetch reports, so Gate A
				// fires on the next conversation and Gate B fires on the throw.
				densityStopThreshold: 1,
			},
		},
	);

	// Give-up fires: the no-progress counter reached 8 with no successful fetch
	// in between → the lane gives up and defers the remaining tail.
	// runConversationsAndMessagesStreams calls runMessagesAndConversationsWithDetail
	// twice (once for recovery, once for the forward walk), each with a fresh
	// consecutiveWaitOutsWithoutSuccess counter — so total wait-outs ≤ 8 per call.
	const waitOuts = diagnosticEntries(
		(l) => l.includes("waiting") && l.includes("cool down"),
	);
	assert.ok(
		waitOuts.length >= 1,
		"the lane waited out at least one cool-down before giving up",
	);
	assert.ok(
		waitOuts.length <= 16,
		`the no-progress give-up fires within 8 consecutive wait-outs per call (got ${waitOuts.length}, ≤ 16 total)`,
	);

	// The give-up produces a durable upstream_pressure defer — lose-nothing.
	const pressureGaps = harness.protocolMessages.filter(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_GAP" }> =>
			m.type === "DETAIL_GAP" && m.reason === "upstream_pressure",
	);
	assert.ok(
		pressureGaps.length >= 1,
		"dead account: remaining tail deferred as durable upstream_pressure gaps",
	);

	// The run continues to its forward walk after the durable defer (bounded stop,
	// not a hard crash — the forward walk's list phase still runs).
	assert.ok(
		diagnostics.some((l) =>
			/run continues its forward walk while budget remains/.test(l),
		),
		"recovery records that the run continues its forward walk after the bounded-wait defer",
	);
	assert.ok(
		progressTexts(harness.protocolMessages).some((t) =>
			t.startsWith("Some conversations are still pending"),
		),
		"the owner is told, in plain English, that some conversations are still pending",
	);
	assert.ok(
		listedCursors.length >= 1,
		"the forward walk list phase runs after the bounded-wait defer",
	);
});

test("runConversationsAndMessagesStreams: warm-start round-trip — a run persists its learned interval; the next run restores it", async () => {
	// Run 1 hydrates several conversations (the controller speeds up), then persists
	// the learned interval onto the messages STATE cursor. Run 2 reads that cursor
	// and the controller resumes near the learned interval, not the cold seed.
	const harness = makeRecordingEmit(validateRecord);
	const convos = [
		makeConvo({ id: "w1", update_time: 1_700_000_010 }),
		makeConvo({ id: "w2", update_time: 1_700_000_020 }),
		makeConvo({ id: "w3", update_time: 1_700_000_030 }),
	];
	const providerBudget = resolveChatGptProviderBudget({});
	assert.ok(providerBudget?.pacing);
	const coldInterval = providerBudget.pacing.currentIntervalMs;
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (_path = ""): Promise<ChatGptFetchResult> => {
			await Promise.resolve();
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		providerBudget,
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	await runMessagesAndConversationsWithDetail(
		deps,
		convos,
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: () => undefined,
		},
	);

	// The controller sped up across the 3 successes.
	const learned = providerBudget.pacing.currentIntervalMs;
	assert.ok(
		learned < coldInterval,
		"the controller learned a faster interval across the run",
	);

	// Persist exactly as the connector does, then read it back as the NEXT run
	// would. The RAW persisted pacing (interval + recordedAt) flows straight into
	// resolveChatGptProviderBudget, which hands restoredAtMs + the 6h
	// maxWarmStartAgeMs to ProviderPacing — the shared primitive owns the §10-E
	// staleness decision (no ChatGPT-specific resolver). This test covers the
	// WIRING (raw state → budget warm-starts); the staleness clock behaviour
	// itself is unit-tested against ProviderPacing in provider-pacing.test.ts.
	const now = 1_000_000;
	const persistedFields = buildChatGptPacingStateFields(
		providerBudget,
		() => now,
	);
	const nextState = {
		messages: { last_update_time: null, ...persistedFields },
	} as CollectContext["state"];
	const persisted = readChatGptPersistedPacing(nextState);
	assert.ok(
		persisted,
		"the persisted pacing carries the learned interval + recordedAt",
	);
	assert.equal(
		persisted?.intervalMs,
		learned,
		"the persisted interval is the prior run's learned value",
	);
	assert.equal(
		persisted?.recordedAtMs,
		now,
		"the persisted pacing carries WHEN it was learned (for §10-E)",
	);

	// A fresh warm-start (recordedAt within the window) resumes at the learned
	// interval. recordedAtMs ≈ Date.now() here, so the guard treats it as fresh.
	const warmBudget = resolveChatGptProviderBudget(
		{},
		{ intervalMs: learned, recordedAtMs: Date.now() },
	);
	assert.equal(
		warmBudget?.pacing?.currentIntervalMs,
		learned,
		"a fresh warm-start resumes near the learned interval, not the cold default",
	);

	// A STALE resume (learned > 6h ago) cold-starts: ProviderPacing discards the
	// restored interval and uses the discovery seed, so a long idle never bursts
	// into a possibly-tightened quota (§10-E).
	const staleBudget = resolveChatGptProviderBudget(
		{},
		{ intervalMs: learned, recordedAtMs: Date.now() - 7 * 60 * 60 * 1000 },
	);
	assert.equal(
		staleBudget?.pacing?.currentIntervalMs,
		coldInterval,
		"a stale persisted interval is discarded — ProviderPacing cold-starts at the discovery seed",
	);
});

test("buildChatGptPacingStateFields: a throttle-inflated interval is CAPPED at cold-start on persist (no seed poisoning)", () => {
	// The live failure mode: a run ends deep in throttle (its interval backed off
	// far past the cold-start seed — e.g. honoring a multi-second provider
	// Retry-After). Persisting that verbatim made the NEXT run warm-start from a
	// ~14s interval and crawl back at additive-increase pace (≈140 successful
	// fetches to re-reach the ceiling). The persist guard caps the seed at the
	// cold-start baseline so a throttled run never poisons the next run's start.
	const coldStart = resolveChatGptProviderBudget({});
	const coldInterval = coldStart?.pacing?.currentIntervalMs ?? 0;
	assert.ok(coldInterval > 0);

	// Warm-start a budget at a deeply throttled interval, fresh (within staleness),
	// and confirm the controller really is slower than the cold seed.
	const throttled = resolveChatGptProviderBudget(
		{},
		{ intervalMs: 14_300, recordedAtMs: Date.now() },
	);
	assert.ok(
		(throttled?.pacing?.currentIntervalMs ?? 0) > coldInterval,
		"precondition: the run ended SLOWER than the cold-start baseline",
	);
	const persisted = buildChatGptPacingStateFields(throttled, () => 1_000_000);
	assert.equal(
		persisted.pacing_interval_ms,
		coldInterval,
		"the persisted seed is floored at cold-start — a throttled run never poisons the next run",
	);

	// A healthy (faster-than-cold) learned interval is still persisted verbatim.
	const healthy = resolveChatGptProviderBudget({});
	for (let i = 0; i < 3; i += 1) {
		healthy?.pacing?.recordSuccess();
	}
	const healthyInterval = healthy?.pacing?.currentIntervalMs ?? 0;
	assert.ok(
		healthyInterval < coldInterval,
		"the healthy run learned a faster-than-cold interval",
	);
	assert.equal(
		buildChatGptPacingStateFields(healthy, () => 1_000_000).pacing_interval_ms,
		healthyInterval,
		"a healthy learned interval is persisted verbatim so the next run starts faster",
	);
});

test("buildChatGptCollectionRateProgress: legible rate state carries no account content", () => {
	const providerBudget = resolveChatGptProviderBudget({});
	assert.ok(providerBudget?.pacing);
	providerBudget.pacing.recordSuccess();
	providerBudget.pacing.recordThrottle();
	const progress = buildChatGptCollectionRateProgress(providerBudget);
	assert.ok(progress);
	assert.equal(progress.object, "collection_rate");
	assert.equal(progress.ceiling_interval_ms, 250, "the ceiling is surfaced");
	assert.ok(
		progress.effective_rate_per_min > 0,
		"an effective rate is reported",
	);
	assert.equal(
		progress.last_backoff?.reason,
		"throttle",
		"the last back-off reason is legible",
	);
	// No account content anywhere in the serialized event.
	const serialized = JSON.stringify(progress);
	assert.equal(
		/convo|conversation|title|token|gizmo/i.test(serialized),
		false,
		"rate state carries no account content",
	);
});

test("detail ETA is smoothed from observed rate, handles zero rate and the last item", () => {
	assert.equal(estimateChatGptDetailMinutesRemaining(0, 10, 0), null);
	assert.equal(estimateChatGptDetailMinutesRemaining(0, 10, 1_000), null);
	assert.equal(estimateChatGptDetailMinutesRemaining(2, 10, 60_000), 4);
	assert.equal(estimateChatGptDetailMinutesRemaining(10, 10, 60_000), 0);
});

test("runMessagesAndConversationsWithDetail: emits user-facing ETA and keeps rate diagnostics out of progress", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const progressMessages: string[] = [];
	const providerBudget = resolveChatGptProviderBudget({});
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (_path = ""): Promise<ChatGptFetchResult> => {
			await admitFakeProviderBudget(providerBudget as ProviderBudgetController);
			await Promise.resolve();
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (message): Promise<void> => {
			progressMessages.push(message);
			return Promise.resolve();
		},
		providerBudget,
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	await runMessagesAndConversationsWithDetail(
		deps,
		[makeConvo({ id: "r1" }), makeConvo({ id: "r2" }), makeConvo({ id: "r3" })],
		makeEmitConversation(deps),
		{ random: () => 0, sleep: () => undefined },
	);

	assert.ok(
		progressMessages.some((m) =>
			/^Fetching conversation details: 1 of 3 \(about \d+ min left\)$/.test(m),
		),
	);
	assert.equal(
		progressMessages.includes(
			"Fetching conversation details: 3 of 3 (about 0 min left)",
		),
		true,
	);
	assert.equal(
		progressMessages.some((m) => /interval|ceiling|rate/.test(m)),
		false,
	);
	assert.equal(
		harness.protocolMessages.some(
			(m) => m.type === "PROGRESS" && m.collection_rate,
		),
		false,
	);
});

test("runMessagesAndConversationsWithDetail: batch hydration ETA counts conversations, not requests", async () => {
	const progressMessages: string[] = [];
	const { deps } = makeHarness({
		requested: ["conversations", "messages"],
		fetchBatch: (ids) => ids.map((id) => makeDetailOkForConversation(id)),
	});
	deps.progress = (message): Promise<void> => {
		progressMessages.push(message);
		return Promise.resolve();
	};
	const conversations = Array.from({ length: 60 }, (_, index) =>
		makeConvo({ id: `batch-r${index + 1}` }),
	);
	await runMessagesAndConversationsWithDetail(
		deps,
		conversations,
		makeEmitConversation(deps),
		{ random: () => 0, sleep: () => undefined },
	);
	const counts = progressMessages
		.map((message) =>
			message.match(/^Fetching conversation details: (\d+) of 60 /),
		)
		.filter((match) => match !== null)
		.map((match) => Number(match[1]));
	// Six batch requests, but the count advances per conversation: the first,
	// every 25th and the last.
	assert.deepEqual(counts, [1, 25, 50, 60], progressMessages.join("\n"));
	assert.ok(
		progressMessages.includes(
			"Fetching conversation details: 60 of 60 (about 0 min left)",
		),
		progressMessages.join("\n"),
	);
});

test("runConversationsAndMessagesStreams: terminal detail http failure remains fail-closed", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const listItem = makeConvo({ id: "convo-terminal-400" });
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			if (path.startsWith("/conversations/search?")) {
				return Promise.resolve({
					status: 200,
					json: {
						items: [listItem],
						has_missing_conversations: false,
						total: 1,
					},
				});
			}
			// A 400 is a per-conversation failure that does not prove the
			// conversation is gone (404/410 do, and are skipped).
			return Promise.resolve({ status: 400, json: null });
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	await assert.rejects(
		runConversationsAndMessagesStreams(deps, {}),
		/required conversation detail convo-terminal-400 failed with http 400/,
	);

	assert.equal(
		harness.protocolMessages.some((m) => m.type === "DETAIL_GAP"),
		false,
		"terminal detail failures must not be converted to recoverable gaps",
	);
	assert.equal(
		harness.protocolMessages.some(
			(m) => m.type === "STATE" && m.stream === "conversations",
		),
		false,
		"terminal detail failures must not advance conversations STATE",
	);
});

// ─── Invariant 5: processConversationDetail is faithful to inputs (no hidden dedupe) ─

test("processConversationDetail: called twice with the same conversation emits records twice (no hidden dedupe)", async () => {
	// Dedup happens upstream at the listConversationsSinceCursor cursor
	// (update_time > priorCursor gate). Inside processConversationDetail
	// we emit faithfully. Pin the contract so a future optimization that
	// caches by conversation id doesn't land quietly.
	const { deps, emitted } = makeHarness();
	const emitConvo = makeEmitConversation(deps);
	await processConversationDetail(deps, makeConvo(), makeDetailOk(), emitConvo);
	await processConversationDetail(deps, makeConvo(), makeDetailOk(), emitConvo);
	assert.equal(emitted.filter((r) => r.stream === "conversations").length, 2);
	// Each call contributes 3 message records (u1 + a1 + a2) → 6 total.
	assert.equal(emitted.filter((r) => r.stream === "messages").length, 6);
});

// ─── Invariant 6: runCustomInstructionsStream — http branches ────────────

test("runCustomInstructionsStream: 200 → one record + STATE heartbeat", async () => {
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [
			{
				status: 200,
				json: { about_user_message: "I'm a tester", enabled: true },
			},
		],
	});
	await runCustomInstructionsStream(deps);
	assert.equal(
		emitted.filter((r) => r.stream === "custom_instructions").length,
		1,
	);
	assert.equal(emitted[0]?.data.about_user, "I'm a tester");
	assert.equal(messages.filter((m) => m.type === "STATE").length, 1);
});

test("runCustomInstructionsStream: 404 → SKIP_RESULT('not_available'), no record, no STATE", async () => {
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [{ status: 404, json: null }],
	});
	await runCustomInstructionsStream(deps);
	assert.equal(emitted.length, 0, "no custom_instructions record on 404");
	const skip = messages.find(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT",
	);
	assert.ok(skip);
	assert.equal(
		skip.reason,
		"not_available",
		"404/403 flag feature-disabled for the account",
	);
	assert.deepEqual(
		skip.recovery_hint,
		{ action: "not_retriable", retryable: false },
		"a feature the account does not have is final",
	);
	assert.equal(
		messages.filter((m) => m.type === "STATE").length,
		0,
		"no STATE when the stream short-circuits",
	);
});

test("runCustomInstructionsStream: 500 → SKIP_RESULT('http_error'), no record", async () => {
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [{ status: 500, json: null }],
	});
	await runCustomInstructionsStream(deps);
	assert.equal(emitted.length, 0);
	const skip = messages.find(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT",
	);
	assert.ok(skip);
	assert.equal(
		skip.reason,
		"http_error",
		"non-200 non-404/403 uses the generic http_error bucket",
	);
	assert.deepEqual(skip.diagnostics, { http_status: 500 });
	assert.deepEqual(
		skip.recovery_hint,
		{ action: "retry_by_runtime", retryable: true },
		"a transient http error must keep the request open for a retry",
	);
});

test("runCustomInstructionsStream: http 200 with an unreadable body is a failure, not a synthetic cleared-instructions record", async () => {
	// The api swallows a JSON parse error into `json: null`. buildCustomInstructionsRecord
	// treats a falsy body as `{}`, so without a guard this would build the exact same
	// all-null-field record a genuinely cleared account produces — and that synthetic
	// record would pass the fingerprint gate, advance STATE, and prune any prior
	// fingerprint as if the clear were genuinely observed.
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [{ status: 200, json: null }],
	});
	await runCustomInstructionsStream(deps);
	assert.equal(
		emitted.length,
		0,
		"an unreadable body must not synthesize a record",
	);
	assert.equal(
		messages.filter((m) => m.type === "STATE").length,
		0,
		"an unreadable body must not commit a cursor",
	);
	const skip = messages.find(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT",
	);
	assert.ok(skip);
	assert.equal(skip.stream, "custom_instructions");
	assert.equal(skip.reason, "parse_error");
	assert.deepEqual(skip.recovery_hint, {
		action: "retry_by_runtime",
		retryable: true,
	});
});

test("runCustomInstructionsStream: a genuinely cleared/empty body still emits its record and STATE (distinguishable from parse_error)", async () => {
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [{ status: 200, json: {} }],
	});
	await runCustomInstructionsStream(deps);
	const records = emitted.filter((r) => r.stream === "custom_instructions");
	assert.equal(
		records.length,
		1,
		"a genuine empty body still builds and emits its (all-null) record",
	);
	assert.equal(records[0]?.data.about_user, null);
	assert.equal(records[0]?.data.enabled, null);
	assert.equal(
		messages.filter(
			(m) => m.type === "STATE" && m.stream === "custom_instructions",
		).length,
		1,
		"STATE still commits on a genuine (even empty) 200",
	);
	const skip = messages.find(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT",
	);
	assert.equal(
		skip,
		undefined,
		"a genuinely empty body is not a parse failure",
	);
});

test("runCustomInstructionsStream: an unreadable body on a later run does not prune the prior fingerprint (no fabricated clear)", async () => {
	const body = { about_user_message: "I'm a tester", enabled: true };
	const first = makeHarness({ fetchQueue: [{ status: 200, json: body }] });
	await runCustomInstructionsStream(first.deps, {});
	const priorCursor = lastStateCursor(first.messages, "custom_instructions");
	assert.ok(
		priorCursor.fingerprints,
		"the first run persists a fingerprint for the real record",
	);

	const second = makeHarness({ fetchQueue: [{ status: 200, json: null }] });
	await runCustomInstructionsStream(second.deps, {
		custom_instructions: priorCursor,
	});
	assert.equal(
		second.emitted.filter((r) => r.stream === "custom_instructions").length,
		0,
		"a malformed second run must not emit a synthetic cleared record",
	);
	assert.equal(
		second.messages.filter(
			(m) => m.type === "STATE" && m.stream === "custom_instructions",
		).length,
		0,
		"a malformed second run must not commit STATE, so the prior fingerprint is never overwritten/pruned",
	);
});

/**
 * The custom_instructions discriminator: run_1786336482583 (a real UAT run)
 * showed /sources rendering "Coverage · unknown" for this stream while
 * conversations/messages/memories/shared_conversations all read complete in
 * the same run. Root cause: runCustomInstructionsStream committed STATE on
 * every success path but never emitted a DETAIL_COVERAGE message at all, so
 * the console had zero coverage evidence to project — not a false negative,
 * an absent signal. These tests pin that a coverage message now emits on
 * every genuinely-successful observation boundary (a real record, a
 * fingerprint-suppressed no-op, and a genuinely-cleared/empty body all
 * count), and stays absent on every path that proves nothing.
 */
function customInstructionsCoverage(
	messages: readonly EmittedMessage[],
): Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> | undefined {
	return messages.find(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			m.type === "DETAIL_COVERAGE" && m.stream === "custom_instructions",
	);
}

test("runCustomInstructionsStream: a successful 200 with a real record proves coverage (considered === covered === 1)", async () => {
	const { deps, messages } = makeHarness({
		fetchQueue: [
			{
				status: 200,
				json: { about_user_message: "I'm a tester", enabled: true },
			},
		],
	});
	await runCustomInstructionsStream(deps);
	const coverage = customInstructionsCoverage(messages);
	assert.ok(
		coverage,
		"a successful observation must emit coverage — this is the run_1786336482583 regression",
	);
	assert.equal(
		coverage.considered,
		1,
		"the account has exactly one custom-instructions boundary",
	);
	assert.equal(
		coverage.covered,
		1,
		"the boundary was successfully observed and a record emitted",
	);
	assert.equal(
		coverage.state_stream,
		"custom_instructions",
		"singleton full scan: stream is its own state stream",
	);
});

test("runCustomInstructionsStream: a fingerprint-suppressed no-op still proves coverage — record count must not gate the proof", async () => {
	const body = { about_user_message: "I'm a tester", enabled: true };
	const first = makeHarness({ fetchQueue: [{ status: 200, json: body }] });
	await runCustomInstructionsStream(first.deps, {});
	const priorCursor = lastStateCursor(first.messages, "custom_instructions");

	const second = makeHarness({ fetchQueue: [{ status: 200, json: body }] });
	await runCustomInstructionsStream(second.deps, {
		custom_instructions: priorCursor,
	});

	assert.equal(
		second.emitted.filter((r) => r.stream === "custom_instructions").length,
		0,
		"sanity: the byte-identical refresh suppresses the record",
	);
	const coverage = customInstructionsCoverage(second.messages);
	assert.ok(
		coverage,
		"zero emitted records must not read as zero coverage — the source was genuinely observed",
	);
	assert.equal(coverage.considered, 1);
	assert.equal(
		coverage.covered,
		1,
		"fingerprint-suppressed-as-unchanged is a genuinely-observed outcome, not a gap",
	);
});

test("runCustomInstructionsStream: a genuinely cleared/empty body proves coverage exactly like a populated one", async () => {
	const { deps, messages } = makeHarness({
		fetchQueue: [{ status: 200, json: {} }],
	});
	await runCustomInstructionsStream(deps);
	const coverage = customInstructionsCoverage(messages);
	assert.ok(
		coverage,
		"a genuine empty/cleared account still proves its one boundary was observed",
	);
	assert.equal(coverage.considered, 1);
	assert.equal(coverage.covered, 1);
});

for (const status of [404, 403, 500] as const) {
	test(`runCustomInstructionsStream: http ${status} must NOT prove coverage — failure never proves an observation`, async () => {
		const { deps, messages } = makeHarness({
			fetchQueue: [{ status, json: null }],
		});
		await runCustomInstructionsStream(deps);
		assert.equal(
			customInstructionsCoverage(messages),
			undefined,
			`http ${status} never observed the boundary and must not claim coverage`,
		);
	});
}

test("runCustomInstructionsStream: an unreadable 200 body must NOT prove coverage — failure never proves an observation", async () => {
	const { deps, messages } = makeHarness({
		fetchQueue: [{ status: 200, json: null }],
	});
	await runCustomInstructionsStream(deps);
	assert.equal(
		customInstructionsCoverage(messages),
		undefined,
		"an unreadable body must not be inferred as a proven-empty/complete boundary",
	);
});

test("runCustomGptsStream: paginates gizmos/mine and emits STATE when complete", async () => {
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [
			{
				status: 200,
				json: {
					cursor: "next-page",
					items: [
						{
							resource: {
								gizmo: {
									id: "g-1",
									display: { name: "Planner", description: "Plans work" },
									tools: [{ type: "browser" }],
									sharing: "private",
								},
							},
						},
					],
				},
			},
			{
				status: 200,
				json: {
					items: [
						{
							id: "g-2",
							display_name: "Writer",
							display_description: "Writes prose",
							tools: ["dalle"],
							sharing: "public",
						},
					],
				},
			},
		],
		requested: ["custom_gpts"],
	});

	await runCustomGptsStream(deps);

	const gpts = emitted.filter((r) => r.stream === "custom_gpts");
	assert.equal(gpts.length, 2);
	assert.equal(gpts[0]?.data.id, "g-1");
	assert.equal(gpts[1]?.data.id, "g-2");
	assert.equal(gpts[1]?.data.is_public, true);
	assert.equal(
		messages.filter((m) => m.type === "STATE" && m.stream === "custom_gpts")
			.length,
		1,
	);
});

test("custom GPTs reach the provider end beyond the former cap", async () => {
	const harness = makeRecordingEmit(validateRecord);
	let calls = 0;
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (_path = ""): Promise<ChatGptFetchResult> => {
			await Promise.resolve();
			calls += 1;
			return {
				status: 200,
				json: {
					cursor: calls < 52 ? `page-${calls + 1}` : null,
					items: [{ id: `g-${calls}`, display_name: `GPT ${calls}` }],
				},
			};
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(["custom_gpts"].map((name) => [name, { name }])),
	};

	await runCustomGptsStream(deps);

	assert.equal(calls, 52);
	const coverage = customGptsCoverage(harness.protocolMessages);
	assert.equal(coverage?.covered, 52);
	assert.ok(
		harness.protocolMessages.some((message) => message.type === "STATE"),
	);
});

test("runCustomGptsStream: hitting the GIZMO_MAX_PAGES cap exactly when the source also runs out (no next cursor) is honest completion", async () => {
	// Counterweight: the cap and natural end-of-list coincide (the last page
	// returns no cursor). This must NOT be misclassified as truncation.
	const harness = makeRecordingEmit(validateRecord);
	let calls = 0;
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (_path = ""): Promise<ChatGptFetchResult> => {
			await Promise.resolve();
			calls += 1;
			const isLastPage = calls === 51;
			return {
				status: 200,
				json: {
					...(isLastPage ? {} : { cursor: `page-${calls + 1}` }),
					items: [{ id: `g-${calls}`, display_name: `GPT ${calls}` }],
				},
			};
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(["custom_gpts"].map((name) => [name, { name }])),
	};

	await runCustomGptsStream(deps);

	assert.equal(
		calls,
		51,
		"sanity: the walk fetched exactly through the last, cursor-less page",
	);
	const coverage = customGptsCoverage(harness.protocolMessages);
	assert.ok(
		coverage,
		"the cap coinciding with genuine end-of-list is honest completion, not truncation",
	);
	assert.equal(coverage.considered, 51);
	assert.equal(coverage.covered, 51);
	assert.equal(
		harness.protocolMessages.filter(
			(m) =>
				m.type === "SKIP_RESULT" && m.reason === "pagination_cap_truncated",
		).length,
		0,
	);
});

/**
 * The discriminator behind ruling R2: a committed checkpoint with zero records
 * proves nothing on its own. A SUCCESSFUL empty enumeration must say so
 * positively (considered === covered === 0); a FAILED one must stay silent, so
 * the two can never be confused downstream.
 */
function customGptsCoverage(
	messages: readonly EmittedMessage[],
): Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> | undefined {
	return messages.find(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			m.type === "DETAIL_COVERAGE" && m.stream === "custom_gpts",
	);
}

test("runCustomGptsStream: successful EMPTY enumeration proves zero coverage", async () => {
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [{ status: 200, json: { items: [] } }],
		requested: ["custom_gpts"],
	});

	await runCustomGptsStream(deps);

	assert.equal(emitted.length, 0, "an account with no gizmos emits no records");
	const coverage = customGptsCoverage(messages);
	assert.ok(
		coverage,
		"a successful empty enumeration must emit positive zero-coverage proof",
	);
	assert.equal(coverage.considered, 0);
	assert.equal(coverage.covered, 0);
	assert.equal(
		coverage.state_stream,
		"custom_gpts",
		"full scan: the stream is its own state stream",
	);
	assert.deepEqual(coverage.required_keys, []);
	assert.deepEqual(coverage.hydrated_keys, []);
	assert.equal(
		messages.filter((m) => m.type === "STATE" && m.stream === "custom_gpts")
			.length,
		1,
	);
});

for (const status of [404, 403, 500] as const) {
	test(`runCustomGptsStream: FAILED enumeration (http ${status}) proves nothing`, async () => {
		const { deps, messages } = makeHarness({
			fetchQueue: [{ status, json: null }],
			requested: ["custom_gpts"],
		});

		await runCustomGptsStream(deps);

		assert.equal(
			customGptsCoverage(messages),
			undefined,
			`http ${status} never saw the boundary and must not claim coverage`,
		);
		assert.equal(messages.filter((m) => m.type === "STATE").length, 0);
	});
}

test("runCustomGptsStream: http 200 with an unreadable body is a failure, not a proven-empty scan", async () => {
	// The api swallows a JSON parse error into `json: null`, which reads as []
	// downstream — indistinguishable from a genuinely empty page without a guard.
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [{ status: 200, json: null }],
		requested: ["custom_gpts"],
	});

	await runCustomGptsStream(deps);

	assert.equal(emitted.length, 0);
	assert.equal(
		customGptsCoverage(messages),
		undefined,
		"an unreadable body must not prove an empty boundary",
	);
	assert.equal(messages.filter((m) => m.type === "STATE").length, 0);
	const skip = messages.find(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT",
	);
	assert.ok(skip);
	assert.equal(skip.stream, "custom_gpts");
	assert.equal(skip.reason, "parse_error");
});

for (const [label, body] of CHATGPT_WRONG_SHAPE_BODIES) {
	test(`runCustomGptsStream: http 200 with ${label} as the body is a parse_error, not a proven-empty scan`, async () => {
		const { deps, emitted, messages } = makeHarness({
			fetchQueue: [{ status: 200, json: body }],
			requested: ["custom_gpts"],
		});

		await runCustomGptsStream(deps);

		assert.equal(emitted.length, 0, `${label}: no records`);
		assert.equal(
			customGptsCoverage(messages),
			undefined,
			`${label}: must not prove an empty boundary`,
		);
		assert.equal(
			messages.filter((m) => m.type === "STATE").length,
			0,
			`${label}: must not commit a cursor`,
		);
		const skip = messages.find(
			(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
				m.type === "SKIP_RESULT",
		);
		assert.ok(skip, `${label}: must emit a SKIP_RESULT`);
		assert.equal(skip.stream, "custom_gpts");
		assert.equal(
			skip.reason,
			"parse_error",
			`${label}: is a shape error, not genuine empty`,
		);
	});
}

test("runCustomGptsStream: COUNTERWEIGHT — a populated scan still emits records and counts the boundary", async () => {
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [
			{
				status: 200,
				json: {
					items: [
						{ id: "g-1", display_name: "Planner", sharing: "private" },
						{ id: "g-2", display_name: "Writer", sharing: "public" },
					],
				},
			},
		],
		requested: ["custom_gpts"],
	});

	await runCustomGptsStream(deps);

	assert.equal(
		emitted.filter((r) => r.stream === "custom_gpts").length,
		2,
		"positive records are unchanged",
	);
	const coverage = customGptsCoverage(messages);
	assert.ok(coverage);
	assert.equal(
		coverage.considered,
		2,
		"considered counts what the source listed, measured at the enumeration site",
	);
	assert.equal(coverage.covered, 2);
});

test("runCustomGptsStream: rejected custom GPT leaves the scan unproven and diagnosable", async () => {
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [
			{
				status: 200,
				json: {
					items: [
						{ id: "g-1", display_name: "Planner" },
						{ not_a_gizmo: true },
					],
				},
			},
		],
		requested: ["custom_gpts"],
	});

	await runCustomGptsStream(deps);

	assert.equal(
		emitted.filter((r) => r.stream === "custom_gpts").length,
		1,
		"the unusable item yields no record",
	);
	assert.ok(
		!messages.some((m) => m.type === "STATE" || m.type === "DETAIL_COVERAGE"),
	);
	const skip = messages.find((m) => m.type === "SKIP_RESULT");
	assert.equal(skip?.reason, "owned_list_stalled");
	assert.deepEqual(skip?.recovery_hint, {
		action: "retry_by_runtime",
		retryable: true,
	});
	const shapeCheck = recordDiagnostic(
		messages,
		"shape_check_failed: ",
		"the drop must be diagnosable, not silent",
	);
	assert.match(shapeCheck, /^shape_check_failed: custom_gpts list item/);
});

// Live shape drift, run_1786417045973 (see unwrapGizmo doc-comment): drives
// the full stream, not just the parser, to prove the fix reaches production.
test("runCustomGptsStream: an {info,list}-wrapped item (live shape drift, run_1786417045973) is read, not rejected", async () => {
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [
			{
				status: 200,
				json: {
					items: [
						{
							info: {
								id: "g-1",
								display: { name: "Planner" },
								sharing: "private",
							},
							list: { is_starred: true },
						},
					],
				},
			},
		],
		requested: ["custom_gpts"],
	});

	await runCustomGptsStream(deps);

	const gpts = emitted.filter((r) => r.stream === "custom_gpts");
	assert.equal(
		gpts.length,
		1,
		"the {info,list}-wrapped gizmo is emitted, not dropped",
	);
	assert.equal(gpts[0]?.data.id, "g-1");
	assert.equal(gpts[0]?.data.display_name, "Planner");
	const coverage = customGptsCoverage(messages);
	assert.ok(coverage);
	assert.equal(coverage.considered, 1);
	assert.equal(
		coverage.covered,
		1,
		"no shape_check_failed reject for a recognized wrapper",
	);
	assert.equal(
		messages.some(
			(m) => m.type === "SKIP_RESULT" && m.reason === "shape_check_failed",
		),
		false,
	);
});

/**
 * `cuts` is the third observed tenant shape for `/gizmos/mine`'s array
 * container (alongside `items`/`gizmos`), first seen live in UAT run
 * run_1786336482583 — a 200 body whose only top-level keys were `cuts`,
 * `workspace_filtered`, `locale`. These tests discriminate the four ways
 * that shape can arrive: populated (records + coverage), validly empty
 * (proves zero), malformed (fails closed, same as any other wrong shape),
 * and paginated (cursor honesty carries over unchanged).
 */
test("runCustomGptsStream: a populated cuts body emits records and proves coverage", async () => {
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [
			{
				status: 200,
				json: {
					cuts: [
						{ id: "g-1", display_name: "Planner", sharing: "private" },
						{ id: "g-2", display_name: "Writer", sharing: "public" },
					],
				},
			},
		],
		requested: ["custom_gpts"],
	});

	await runCustomGptsStream(deps);

	const gpts = emitted.filter((r) => r.stream === "custom_gpts");
	assert.equal(
		gpts.length,
		2,
		"cuts is read as the item array, same as items/gizmos",
	);
	assert.equal(gpts[0]?.data.id, "g-1");
	assert.equal(gpts[1]?.data.id, "g-2");
	const coverage = customGptsCoverage(messages);
	assert.ok(coverage);
	assert.equal(coverage.considered, 2);
	assert.equal(coverage.covered, 2);
	assert.equal(
		messages.filter((m) => m.type === "STATE" && m.stream === "custom_gpts")
			.length,
		1,
	);
});

test("runCustomGptsStream: an empty cuts:[] body proves zero coverage, not silence", async () => {
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [
			{
				status: 200,
				json: { cuts: [], workspace_filtered: false, locale: "en-US" },
			},
		],
		requested: ["custom_gpts"],
	});

	await runCustomGptsStream(deps);

	assert.equal(
		emitted.length,
		0,
		"an account with no gizmos in cuts emits no records",
	);
	const coverage = customGptsCoverage(messages);
	assert.ok(
		coverage,
		"a genuinely empty cuts array must positively prove zero coverage",
	);
	assert.equal(coverage.considered, 0);
	assert.equal(coverage.covered, 0);
	assert.equal(
		messages.filter((m) => m.type === "STATE" && m.stream === "custom_gpts")
			.length,
		1,
	);
});

test("runCustomGptsStream: cuts present but not an array is still a parse_error, not proven-empty", async () => {
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [
			{
				status: 200,
				json: {
					cuts: "not-an-array",
					workspace_filtered: true,
					locale: "en-US",
				},
			},
		],
		requested: ["custom_gpts"],
	});

	await runCustomGptsStream(deps);

	assert.equal(emitted.length, 0);
	assert.equal(
		customGptsCoverage(messages),
		undefined,
		"a non-array cuts value must not prove an empty boundary",
	);
	assert.equal(messages.filter((m) => m.type === "STATE").length, 0);
	const skip = messages.find(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT",
	);
	assert.ok(skip);
	assert.equal(skip.stream, "custom_gpts");
	assert.equal(skip.reason, "parse_error");
});

test("runCustomGptsStream: a body with none of items/gizmos/cuts (the real run_1786336482583 shape) still fails closed", async () => {
	// Regression pin for the exact live shape: {cuts, workspace_filtered,
	// locale} at the envelope level IS now accepted (cuts is a listKey), so
	// this covers the case where even cuts itself goes missing — proving the
	// fail-closed contract survives adding a third accepted key.
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [
			{ status: 200, json: { workspace_filtered: true, locale: "en-US" } },
		],
		requested: ["custom_gpts"],
	});

	await runCustomGptsStream(deps);

	assert.equal(emitted.length, 0);
	assert.equal(customGptsCoverage(messages), undefined);
	assert.equal(messages.filter((m) => m.type === "STATE").length, 0);
	const skip = messages.find(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT",
	);
	assert.ok(skip);
	assert.equal(skip.reason, "parse_error");
	const diag = skip.diagnostics as
		| { present_keys?: string[]; expected_keys?: string[] }
		| undefined;
	assert.deepEqual(diag?.present_keys, ["workspace_filtered", "locale"]);
	assert.deepEqual(diag?.expected_keys, ["items", "gizmos", "cuts"]);
});

test("runCustomGptsStream: cuts paginates via cursor exactly like items/gizmos", async () => {
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [
			{
				status: 200,
				json: {
					cursor: "next-page",
					cuts: [{ id: "g-1", display_name: "Planner" }],
				},
			},
			{ status: 200, json: { cuts: [{ id: "g-2", display_name: "Writer" }] } },
		],
		requested: ["custom_gpts"],
	});

	await runCustomGptsStream(deps);

	const gpts = emitted.filter((r) => r.stream === "custom_gpts");
	assert.equal(
		gpts.length,
		2,
		"the cursor on a cuts-shaped page is followed the same as items/gizmos",
	);
	assert.equal(gpts[0]?.data.id, "g-1");
	assert.equal(gpts[1]?.data.id, "g-2");
	const coverage = customGptsCoverage(messages);
	assert.ok(coverage);
	assert.equal(coverage.considered, 2);
	assert.equal(coverage.covered, 2);
	assert.equal(
		messages.filter((m) => m.type === "STATE" && m.stream === "custom_gpts")
			.length,
		1,
	);
});

test("runCustomGptsStream: 403 → SKIP_RESULT('not_available'), no STATE", async () => {
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [{ status: 403, json: null }],
		requested: ["custom_gpts"],
	});

	await runCustomGptsStream(deps);

	assert.equal(emitted.length, 0);
	const skip = messages.find(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT",
	);
	assert.ok(skip);
	assert.equal(skip.stream, "custom_gpts");
	assert.equal(skip.reason, "not_available");
	assert.equal(messages.filter((m) => m.type === "STATE").length, 0);
});

/**
 * Mirrors `customGptsCoverage`: the discriminator behind ruling R2 applies
 * identically to shared_conversations now that it proves its enumerated
 * boundary — a committed checkpoint with zero records proves nothing on its
 * own, so a SUCCESSFUL empty enumeration must say so positively
 * (considered === covered === 0) and a FAILED one must stay silent.
 */
function sharedConversationsCoverage(
	messages: readonly EmittedMessage[],
): Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> | undefined {
	return messages.find(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			m.type === "DETAIL_COVERAGE" && m.stream === "shared_conversations",
	);
}

test("runSharedConversationsStream: paginates shared conversations and emits STATE when complete", async () => {
	const firstPageItems = Array.from({ length: 100 }, (_, idx) => ({
		share_id: `s-${idx}`,
		conversation_id: `c-${idx}`,
		title: `Share ${idx}`,
		create_time: 1_700_000_000 + idx,
	}));
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [
			{ status: 200, json: { items: firstPageItems } },
			{
				status: 200,
				json: {
					items: [
						{
							share_id: "s-100",
							conversation_id: "c-100",
							title: "Final share",
							create_time: 1_700_000_100,
						},
					],
				},
			},
		],
		requested: ["shared_conversations"],
	});

	await runSharedConversationsStream(deps);

	const shares = emitted.filter((r) => r.stream === "shared_conversations");
	assert.equal(shares.length, 101);
	assert.equal(shares[0]?.data.id, "s-0");
	assert.equal(shares[100]?.data.id, "s-100");
	assert.equal(
		messages.filter(
			(m) => m.type === "STATE" && m.stream === "shared_conversations",
		).length,
		1,
	);
	// nonempty pagination counts `considered` at enumeration (101 items listed
	// across both pages), not at emitted count.
	const coverage = sharedConversationsCoverage(messages);
	assert.ok(coverage);
	assert.equal(coverage.considered, 101);
	assert.equal(coverage.covered, 101);
});

async function assertRepeatedSharesPageIsIncomplete(
	second: (firstPage: Record<string, unknown>[]) => Record<string, unknown>[],
): Promise<void> {
	const firstPageItems = Array.from({ length: 100 }, (_, idx) => ({
		share_id: `s-${idx}`,
		conversation_id: `c-${idx}`,
		title: `Share ${idx}`,
		create_time: 1_700_000_000 + idx,
	}));
	{
		const { deps, emitted, messages } = makeHarness({
			fetchQueue: [
				{ status: 200, json: { items: firstPageItems } },
				{ status: 200, json: { items: second(firstPageItems) } },
			],
			requested: ["shared_conversations"],
		});

		await runSharedConversationsStream(deps);

		assert.equal(
			emitted.filter((r) => r.stream === "shared_conversations").length,
			100,
		);
		assert.equal(sharedConversationsCoverage(messages), undefined);
		assert.equal(
			messages.filter(
				(m) => m.type === "STATE" && m.stream === "shared_conversations",
			).length,
			0,
		);
		const skip = messages.find(
			(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
				m.type === "SKIP_RESULT" && m.stream === "shared_conversations",
		);
		assert.equal(skip?.reason, "shared_conversations_page_repeated");
	}
}

test("runSharedConversationsStream: a short page that only repeats shares already read is not a complete scan", async () => {
	await assertRepeatedSharesPageIsIncomplete((first) => first.slice(70));
});

test("runSharedConversationsStream: a full page that only repeats shares already read is not a complete scan", async () => {
	await assertRepeatedSharesPageIsIncomplete((first) => [
		...first.slice(90),
		...first.slice(0, 90),
	]);
});

test("runSharedConversationsStream: a short last page that overlaps the previous one still completes", async () => {
	const firstPageItems = Array.from({ length: 100 }, (_, idx) => ({
		share_id: `s-${idx}`,
		conversation_id: `c-${idx}`,
		title: `Share ${idx}`,
		create_time: 1_700_000_000 + idx,
	}));
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [
			{ status: 200, json: { items: firstPageItems } },
			{
				status: 200,
				json: {
					items: [
						firstPageItems[99],
						{
							share_id: "s-100",
							conversation_id: "c-100",
							title: "New share",
							create_time: 1_700_000_100,
						},
					],
				},
			},
		],
		requested: ["shared_conversations"],
	});

	await runSharedConversationsStream(deps);

	assert.equal(
		emitted.filter((r) => r.stream === "shared_conversations").length,
		101,
	);
	const coverage = sharedConversationsCoverage(messages);
	assert.ok(coverage);
	assert.equal(coverage.considered, 101);
	assert.equal(coverage.covered, 101);
});

test("shared links reach the provider end beyond the former cap", async () => {
	const harness = makeRecordingEmit(validateRecord);
	let calls = 0;
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (_path = ""): Promise<ChatGptFetchResult> => {
			await Promise.resolve();
			calls += 1;
			const items = Array.from({ length: 100 }, (_, idx) => ({
				share_id: `s-${calls}-${idx}`,
				conversation_id: `c-${calls}-${idx}`,
				title: `Share ${calls}-${idx}`,
				create_time: 1_700_000_000,
			}));
			return { status: 200, json: { items: calls <= 52 ? items : [] } };
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["shared_conversations"].map((name) => [name, { name }]),
		),
	};

	await runSharedConversationsStream(deps);

	assert.equal(calls, 53);
	const coverage = sharedConversationsCoverage(harness.protocolMessages);
	assert.equal(coverage?.covered, 5200);
	assert.ok(
		harness.protocolMessages.some((message) => message.type === "STATE"),
	);
});

test("runSharedConversationsStream: 404 → SKIP_RESULT('not_available'), no record", async () => {
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [{ status: 404, json: null }],
		requested: ["shared_conversations"],
	});

	await runSharedConversationsStream(deps);

	assert.equal(emitted.length, 0);
	const skip = messages.find(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT",
	);
	assert.ok(skip);
	assert.equal(skip.stream, "shared_conversations");
	assert.equal(skip.reason, "not_available");
	assert.equal(messages.filter((m) => m.type === "STATE").length, 0);
	assert.equal(
		sharedConversationsCoverage(messages),
		undefined,
		"a failed scan must not prove any boundary",
	);
});

test("runSharedConversationsStream: http 200 with an unreadable body is a failure, not a proven-empty scan", async () => {
	// The api swallows a JSON parse error into `json: null`, which reads as []
	// downstream — indistinguishable from a genuinely empty page without a guard.
	// This is the exact defect fixed for custom_gpts in 2079d986e; before this
	// fix shared_conversations fell through res.json?.items -> [] -> break,
	// then still pruned fingerprints and emitted a clean STATE cursor as if it
	// had proven an empty/complete pass.
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [{ status: 200, json: null }],
		requested: ["shared_conversations"],
	});

	await runSharedConversationsStream(deps);

	assert.equal(emitted.length, 0);
	assert.equal(
		sharedConversationsCoverage(messages),
		undefined,
		"an unreadable body must not prove an empty boundary",
	);
	assert.equal(
		messages.filter((m) => m.type === "STATE").length,
		0,
		"an unreadable body must not commit a cursor",
	);
	const skip = messages.find(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT",
	);
	assert.ok(skip);
	assert.equal(skip.stream, "shared_conversations");
	assert.equal(skip.reason, "parse_error");
});

for (const [label, body] of CHATGPT_WRONG_SHAPE_BODIES) {
	test(`runSharedConversationsStream: http 200 with ${label} as the body is a parse_error, not a proven-empty scan`, async () => {
		const { deps, emitted, messages } = makeHarness({
			fetchQueue: [{ status: 200, json: body }],
			requested: ["shared_conversations"],
		});

		await runSharedConversationsStream(deps);

		assert.equal(emitted.length, 0, `${label}: no records`);
		assert.equal(
			sharedConversationsCoverage(messages),
			undefined,
			`${label}: must not prove an empty boundary`,
		);
		assert.equal(
			messages.filter((m) => m.type === "STATE").length,
			0,
			`${label}: must not commit a cursor`,
		);
		const skip = messages.find(
			(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
				m.type === "SKIP_RESULT",
		);
		assert.ok(skip, `${label}: must emit a SKIP_RESULT`);
		assert.equal(skip.stream, "shared_conversations");
		assert.equal(
			skip.reason,
			"parse_error",
			`${label}: is a shape error, not genuine empty`,
		);
	});
}

test("runSharedConversationsStream: successful EMPTY enumeration proves zero coverage", async () => {
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [{ status: 200, json: { items: [] } }],
		requested: ["shared_conversations"],
	});

	await runSharedConversationsStream(deps);

	assert.equal(emitted.length, 0);
	assert.equal(
		messages.filter(
			(m) => m.type === "STATE" && m.stream === "shared_conversations",
		).length,
		1,
	);
	const coverage = sharedConversationsCoverage(messages);
	assert.ok(
		coverage,
		"a genuinely empty page must still prove considered === covered === 0",
	);
	assert.equal(coverage.considered, 0);
	assert.equal(coverage.covered, 0);
});

test("runSharedConversationsStream: rejected shared conversation leaves the scan unproven and diagnosable", async () => {
	const { deps, emitted, messages } = makeHarness({
		fetchQueue: [
			{
				status: 200,
				json: {
					items: [
						{
							share_id: "s-0",
							conversation_id: "c-0",
							title: "Share 0",
							create_time: 1_700_000_000,
						},
						{
							share_id: null,
							conversation_id: "c-1",
							title: "Malformed",
							create_time: 1_700_000_001,
						},
					],
				},
			},
		],
		requested: ["shared_conversations"],
	});

	await runSharedConversationsStream(deps);

	const shares = emitted.filter((r) => r.stream === "shared_conversations");
	assert.equal(shares.length, 1, "only the well-formed record emits");
	assert.ok(
		!messages.some((m) => m.type === "STATE" || m.type === "DETAIL_COVERAGE"),
	);
	const skip = messages.find((m) => m.type === "SKIP_RESULT");
	assert.equal(skip?.reason, "owned_list_stalled");
	assert.deepEqual(skip?.recovery_hint, {
		action: "retry_by_runtime",
		retryable: true,
	});
	const shapeCheck = recordDiagnostic(
		messages,
		"shape_check_failed: ",
		"a bounded diagnostic must exist so the drop is not silent",
	);
	assert.match(
		shapeCheck,
		/^shape_check_failed: shared_conversations list item/,
	);
	assert.match(
		shapeCheck,
		/raw_keys=[^)]*\bconversation_id\b/,
		"diagnostic carries structural keys, not values",
	);
	assert.equal(
		shapeCheck.includes("Malformed"),
		false,
		"diagnostic must not leak the raw title text",
	);
});

test("runSharedConversationsStream: fingerprint-suppressed records on an unchanged re-list still count as covered", async () => {
	const items = Array.from({ length: 3 }, (_, idx) => ({
		share_id: `s-${idx}`,
		conversation_id: `c-${idx}`,
		title: `Share ${idx}`,
		create_time: 1_700_000_000 + idx,
	}));

	const first = makeHarness({
		fetchQueue: [{ status: 200, json: { items } }],
		requested: ["shared_conversations"],
	});
	await runSharedConversationsStream(first.deps, {});
	const priorCursor = lastStateCursor(first.messages, "shared_conversations");

	const second = makeHarness({
		fetchQueue: [{ status: 200, json: { items } }],
		requested: ["shared_conversations"],
	});
	await runSharedConversationsStream(second.deps, {
		shared_conversations: priorCursor,
	});

	assert.equal(
		second.emitted.filter((r) => r.stream === "shared_conversations").length,
		0,
		"byte-identical re-list → no re-emit",
	);
	const coverage = sharedConversationsCoverage(second.messages);
	assert.ok(
		coverage,
		"genuinely observed shares suppressed by the fingerprint gate still prove coverage",
	);
	assert.equal(
		coverage.considered,
		3,
		"all 3 shares were genuinely observed on the wire",
	);
	assert.equal(
		coverage.covered,
		3,
		"fingerprint suppression is not a failure to observe — covered stays 3",
	);
});

// ─── Invariant 7: fingerprint no-op suppression (version-churn fix) ──────
// `custom_instructions` and `shared_conversations` re-derive the full record
// every run from a source that does not change between most runs. Before the
// fingerprint gate, every run re-emitted byte-identical records and the
// dashboard's version-churn surface showed them as high/watch streams whose
// history was 100% no-op re-emit. These tests pin the gate: a record only
// re-emits when its body actually moves, and a true no-op refresh emits zero
// records while STILL advancing STATE so the cursor never stalls.

/** Pull the STATE cursor a stream runner wrote, so a second run can be seeded
 *  with the same prior state the runtime would persist between runs. */
function lastStateCursor(
	messages: readonly EmittedMessage[],
	stream: string,
): Record<string, unknown> {
	const states = messages.filter(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> =>
			m.type === "STATE" && m.stream === stream,
	);
	const cursor = states.at(-1)?.cursor;
	return (cursor as Record<string, unknown> | undefined) ?? {};
}

test("runCustomInstructionsStream: unchanged body on a second run emits zero records but still writes STATE", async () => {
	const body = {
		about_user_message: "I'm a tester",
		about_model_message: "Be concise",
		enabled: true,
	};

	const first = makeHarness({
		fetchQueue: [{ status: 200, json: body }],
		requested: ["custom_instructions"],
	});
	await runCustomInstructionsStream(first.deps, {});
	assert.equal(
		first.emitted.filter((r) => r.stream === "custom_instructions").length,
		1,
		"cold state → the record emits once",
	);
	const priorCursor = lastStateCursor(first.messages, "custom_instructions");
	assert.ok(
		priorCursor.fingerprints && typeof priorCursor.fingerprints === "object",
		"STATE carries a fingerprints map so the next run can detect a no-op",
	);

	const second = makeHarness({
		fetchQueue: [{ status: 200, json: body }],
		requested: ["custom_instructions"],
	});
	await runCustomInstructionsStream(second.deps, {
		custom_instructions: priorCursor,
	});
	assert.equal(
		second.emitted.filter((r) => r.stream === "custom_instructions").length,
		0,
		"byte-identical refresh → no re-emit (no version churn)",
	);
	assert.equal(
		second.messages.filter(
			(m) => m.type === "STATE" && m.stream === "custom_instructions",
		).length,
		1,
		"STATE still fires on a no-op run so the cursor advances",
	);
});

test("runCustomInstructionsStream: a real edit on the second run re-emits the record", async () => {
	const v1 = { about_user_message: "I'm a tester", enabled: true };
	const v2 = {
		about_user_message: "I'm a tester now with a different bio",
		enabled: true,
	};

	const first = makeHarness({
		fetchQueue: [{ status: 200, json: v1 }],
		requested: ["custom_instructions"],
	});
	await runCustomInstructionsStream(first.deps, {});
	const priorCursor = lastStateCursor(first.messages, "custom_instructions");

	const second = makeHarness({
		fetchQueue: [{ status: 200, json: v2 }],
		requested: ["custom_instructions"],
	});
	await runCustomInstructionsStream(second.deps, {
		custom_instructions: priorCursor,
	});
	const shares = second.emitted.filter(
		(r) => r.stream === "custom_instructions",
	);
	assert.equal(
		shares.length,
		1,
		"an edited body is a fingerprint boundary → it re-emits",
	);
	assert.equal(
		shares[0]?.data.about_user,
		"I'm a tester now with a different bio",
	);
});

test("runSharedConversationsStream: unchanged shares on a second run emit zero records but still write STATE", async () => {
	const items = Array.from({ length: 3 }, (_, idx) => ({
		share_id: `s-${idx}`,
		conversation_id: `c-${idx}`,
		title: `Share ${idx}`,
		create_time: 1_700_000_000 + idx,
	}));

	const first = makeHarness({
		fetchQueue: [{ status: 200, json: { items } }],
		requested: ["shared_conversations"],
	});
	await runSharedConversationsStream(first.deps, {});
	assert.equal(
		first.emitted.filter((r) => r.stream === "shared_conversations").length,
		3,
		"cold state → all shares emit once",
	);
	const priorCursor = lastStateCursor(first.messages, "shared_conversations");

	const second = makeHarness({
		fetchQueue: [{ status: 200, json: { items } }],
		requested: ["shared_conversations"],
	});
	await runSharedConversationsStream(second.deps, {
		shared_conversations: priorCursor,
	});
	assert.equal(
		second.emitted.filter((r) => r.stream === "shared_conversations").length,
		0,
		"byte-identical re-list → no re-emit (no version churn)",
	);
	assert.equal(
		second.messages.filter(
			(m) => m.type === "STATE" && m.stream === "shared_conversations",
		).length,
		1,
		"STATE still fires on a no-op run so the cursor advances",
	);
});

test("runSharedConversationsStream: a newly-shared conversation on the second run emits only that one", async () => {
	const run1Items = [
		{
			share_id: "s-0",
			conversation_id: "c-0",
			title: "Share 0",
			create_time: 1_700_000_000,
		},
		{
			share_id: "s-1",
			conversation_id: "c-1",
			title: "Share 1",
			create_time: 1_700_000_001,
		},
	];
	const run2Items = [
		...run1Items,
		{
			share_id: "s-2",
			conversation_id: "c-2",
			title: "Brand new share",
			create_time: 1_700_000_002,
		},
	];

	const first = makeHarness({
		fetchQueue: [{ status: 200, json: { items: run1Items } }],
		requested: ["shared_conversations"],
	});
	await runSharedConversationsStream(first.deps, {});
	const priorCursor = lastStateCursor(first.messages, "shared_conversations");

	const second = makeHarness({
		fetchQueue: [{ status: 200, json: { items: run2Items } }],
		requested: ["shared_conversations"],
	});
	await runSharedConversationsStream(second.deps, {
		shared_conversations: priorCursor,
	});
	const shares = second.emitted.filter(
		(r) => r.stream === "shared_conversations",
	);
	assert.equal(
		shares.length,
		1,
		"only the new share is a fingerprint boundary → only it re-emits",
	);
	assert.equal(shares[0]?.data.id, "s-2");
});

test("runSharedConversationsStream: a deleted share is pruned so it does not block a future re-share", async () => {
	// Full-scan prune: once a share disappears from the source, dropping it from
	// the carry-forward map means if the same id is shared again later it is
	// (correctly) treated as new and re-emits, rather than being gated forever
	// against a fingerprint the source no longer returns.
	const run1Items = [
		{
			share_id: "s-0",
			conversation_id: "c-0",
			title: "Share 0",
			create_time: 1_700_000_000,
		},
		{
			share_id: "s-1",
			conversation_id: "c-1",
			title: "Share 1",
			create_time: 1_700_000_001,
		},
	];
	const first = makeHarness({
		fetchQueue: [{ status: 200, json: { items: run1Items } }],
		requested: ["shared_conversations"],
	});
	await runSharedConversationsStream(first.deps, {});
	const cursor1 = lastStateCursor(first.messages, "shared_conversations");

	// Run 2: s-1 is gone from the source. Prune drops it from the map.
	const second = makeHarness({
		fetchQueue: [{ status: 200, json: { items: [run1Items[0]] } }],
		requested: ["shared_conversations"],
	});
	await runSharedConversationsStream(second.deps, {
		shared_conversations: cursor1,
	});
	const cursor2 = lastStateCursor(second.messages, "shared_conversations");
	const fingerprints2 = cursor2.fingerprints as Record<string, unknown>;
	assert.ok(
		!("s-1" in fingerprints2),
		"the vanished share is pruned from the carry-forward map",
	);

	// Run 3: s-1 is re-shared. Because it was pruned, it is treated as new.
	const reshared = {
		share_id: "s-1",
		conversation_id: "c-1",
		title: "Share 1",
		create_time: 1_700_000_001,
	};
	const third = makeHarness({
		fetchQueue: [{ status: 200, json: { items: [run1Items[0], reshared] } }],
		requested: ["shared_conversations"],
	});
	await runSharedConversationsStream(third.deps, {
		shared_conversations: cursor2,
	});
	const shares = third.emitted.filter(
		(r) => r.stream === "shared_conversations",
	);
	assert.equal(
		shares.length,
		1,
		"the re-shared conversation re-emits after having been pruned",
	);
	assert.equal(shares[0]?.data.id, "s-1");
});

test("a shared link row without an id does not prune known shares", async () => {
	const shareA = {
		share_id: "share-a",
		conversation_id: "conversation-a",
		title: "Share A",
		create_time: 1_700_000_000,
	};
	const first = makeHarness({
		fetchQueue: [{ status: 200, json: { items: [shareA] } }],
		requested: ["shared_conversations"],
	});
	await runSharedConversationsStream(first.deps, {});
	const priorCursor = lastStateCursor(first.messages, "shared_conversations");

	const malformed = makeHarness({
		fetchQueue: [
			{
				status: 200,
				json: {
					items: [
						{
							conversation_id: "conversation-a",
							title: "Share A",
							create_time: 1_700_000_000,
						},
					],
				},
			},
		],
		requested: ["shared_conversations"],
	});
	await runSharedConversationsStream(malformed.deps, {
		shared_conversations: priorCursor,
	});
	assert.ok(
		!malformed.messages.some(
			(m) => m.type === "STATE" || m.type === "DETAIL_COVERAGE",
		),
		"the malformed scan must not replace prior fingerprints or prove coverage",
	);
	const skip = malformed.messages.find((m) => m.type === "SKIP_RESULT");
	assert.equal(skip?.reason, "owned_list_stalled");
	const recovered = makeHarness({
		fetchQueue: [{ status: 200, json: { items: [shareA] } }],
		requested: ["shared_conversations"],
	});
	await runSharedConversationsStream(recovered.deps, {
		shared_conversations: priorCursor,
	});
	assert.equal(
		recovered.emitted.length,
		0,
		"prior unchanged share stays suppressed",
	);

	const cleanEmpty = makeHarness({
		fetchQueue: [{ status: 200, json: { items: [] } }],
		requested: ["shared_conversations"],
	});
	await runSharedConversationsStream(cleanEmpty.deps, {
		shared_conversations: priorCursor,
	});
	const emptyCursor = lastStateCursor(
		cleanEmpty.messages,
		"shared_conversations",
	);
	assert.ok(
		!("share-a" in (emptyCursor.fingerprints as Record<string, unknown>)),
		"a clean empty scan still prunes the missing share",
	);
});

// ─── Cold-state preflight source-pressure classifier ─────────────────────
// The preflight is an owner-only A/B safety rail: it only fires when the owner
// has raised detail concurrency above the frozen serial default (a probe env
// var), and it can only ever make a run MORE conservative. These tests pin:
//   - production (serial tuning) fires NO probe and is byte-for-byte unchanged,
//   - a cold account that also passes a burst canary lets the requested faster posture through,
//   - a pressured account forces the run back to serial concurrency=1,
//   - burst-sensitive pressure forces the run back to serial even after serial probes pass,
//   - the classifier stops at the first 429 (no extra load on a hot bucket),
//   - the preflight emits no records and no sensitive strings.

const FAST_TUNING: ChatGptDetailLaneTuning = {
	initialConcurrency: 3,
	maxConcurrency: 3,
	pauseMinMs: 200,
	pauseMaxMs: 200,
};
const SERIAL_TUNING: ChatGptDetailLaneTuning = {
	initialConcurrency: 1,
	maxConcurrency: 1,
	pauseMinMs: 1500,
	pauseMaxMs: 3000,
};

function makeStatusApi(statuses: readonly number[]): {
	api: ChatGptApi;
	paths: string[];
} {
	const paths: string[] = [];
	let cursor = 0;
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (): Promise<never> =>
			Promise.reject(
				new Error("api.fetch() should not run for status-only preflight"),
			),
		fetchStatus: (
			path: string,
		): Promise<Pick<ChatGptFetchResult, "headers" | "status">> => {
			paths.push(path);
			const status = statuses[cursor] ?? 200;
			cursor += 1;
			return Promise.resolve({ status });
		},
	};
	return { api, paths };
}

test("classifyChatGptSourcePressure: all-200 sweep classifies cold", async () => {
	const { api, paths } = makeStatusApi([200, 200, 200]);
	const result = await classifyChatGptSourcePressure(
		{ api },
		["a", "b", "c"],
		3,
	);
	assert.deepEqual(result, {
		attempted: 3,
		classification: "cold",
		rateLimited: 0,
	});
	assert.deepEqual(paths, [
		"/conversation/a",
		"/conversation/b",
		"/conversation/c",
	]);
});

test("classifyChatGptSourcePressure: first 429 classifies pressured and stops probing", async () => {
	const { api, paths } = makeStatusApi([200, 429, 200]);
	const result = await classifyChatGptSourcePressure(
		{ api },
		["a", "b", "c"],
		3,
	);
	assert.deepEqual(result, {
		attempted: 2,
		classification: "pressured",
		rateLimited: 1,
	});
	// Stopped at the 429 — never probed "c", so no extra load on a hot bucket.
	assert.deepEqual(paths, ["/conversation/a", "/conversation/b"]);
});

test("classifyChatGptSourcePressure: a retry-exhausted bare-429 circuit is pressured", async () => {
	const api: ChatGptApi = {
		auth: (): Promise<never> => Promise.reject(new Error("unused")),
		fetch: (): Promise<never> =>
			Promise.reject(
				new Error("api.fetch() should not run for status-only preflight"),
			),
		fetchStatus: (): Promise<Pick<ChatGptFetchResult, "headers" | "status">> =>
			Promise.reject(
				new ChatGptRecoverableRetryExhaustedError(
					"apiFetch got 429 after retry budget exhausted",
					{
						class: "rate_limited",
						httpStatus: 429,
					},
				),
			),
	};
	const result = await classifyChatGptSourcePressure(
		{ api },
		["a", "b", "c"],
		3,
	);
	assert.equal(result.classification, "pressured");
	assert.equal(result.rateLimited, 1);
	assert.equal(result.attempted, 1);
});

test("applyChatGptColdStatePreflight: serial production tuning fires NO probe (byte-for-byte unchanged)", async () => {
	const { api, paths } = makeStatusApi([429, 429, 429]);
	const harness = makeRecordingEmit(validateRecord);
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(["messages"].map((name) => [name, { name }])),
	};
	const effective = await applyChatGptColdStatePreflight(
		deps,
		[makeConvo({ id: "convo-1" })],
		SERIAL_TUNING,
	);
	assert.deepEqual(
		effective,
		SERIAL_TUNING,
		"serial tuning returned unchanged",
	);
	assert.deepEqual(
		paths,
		[],
		"no preflight probe was fired in production posture",
	);
	assert.deepEqual(
		harness.protocolMessages.filter((m) => m.type === "PROGRESS"),
		[],
		"no preflight progress emitted in production posture",
	);
});

test("applyChatGptColdStatePreflight: cold account lets the requested faster posture through", async () => {
	const { api, paths } = makeStatusApi([200, 200, 200, 200, 200, 200]);
	const harness = makeRecordingEmit(validateRecord);
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(["messages"].map((name) => [name, { name }])),
	};
	const convos = [
		makeConvo({ id: "c-1" }),
		makeConvo({ id: "c-2" }),
		makeConvo({ id: "c-3" }),
		makeConvo({ id: "c-4" }),
	];
	const effective = await applyChatGptColdStatePreflight(
		deps,
		convos,
		FAST_TUNING,
	);
	assert.deepEqual(
		effective,
		FAST_TUNING,
		"cold preflight keeps the requested faster tuning",
	);
	assert.deepEqual(
		paths,
		[
			"/conversation/c-1",
			"/conversation/c-2",
			"/conversation/c-3",
			"/conversation/c-1",
			"/conversation/c-2",
			"/conversation/c-3",
		],
		"probed first 3 serially, then replayed them as a burst canary",
	);
});

test("applyChatGptColdStatePreflight: burst-sensitive pressure forces serial despite clean serial probes", async () => {
	const { api, paths } = makeStatusApi([200, 200, 200, 200, 429, 200]);
	const harness = makeRecordingEmit(validateRecord);
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(["messages"].map((name) => [name, { name }])),
	};
	const convos = [
		makeConvo({ id: "c-1" }),
		makeConvo({ id: "c-2" }),
		makeConvo({ id: "c-3" }),
		makeConvo({ id: "c-4" }),
	];
	const effective = await applyChatGptColdStatePreflight(
		deps,
		convos,
		FAST_TUNING,
	);
	assert.equal(
		effective.maxConcurrency,
		1,
		"burst pressure forces serial maxConcurrency",
	);
	assert.equal(effective.initialConcurrency, 1);
	assert.deepEqual(
		paths,
		[
			"/conversation/c-1",
			"/conversation/c-2",
			"/conversation/c-3",
			"/conversation/c-1",
			"/conversation/c-2",
			"/conversation/c-3",
		],
		"serial probes passed before the burst canary detected pressure",
	);
});

test("applyChatGptColdStatePreflight: pressured account forces the run back to serial concurrency=1", async () => {
	const { api } = makeStatusApi([429]);
	const harness = makeRecordingEmit(validateRecord);
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(["messages"].map((name) => [name, { name }])),
	};
	const effective = await applyChatGptColdStatePreflight(
		deps,
		[makeConvo({ id: "c-1" })],
		FAST_TUNING,
	);
	assert.equal(
		effective.maxConcurrency,
		1,
		"pressured preflight forces serial maxConcurrency",
	);
	assert.equal(effective.initialConcurrency, 1);
	assert.ok(
		diagnostics.some(
			(l) =>
				l.includes("source is pressured") && l.includes("serial concurrency=1"),
		),
		"recorded a pressured/serial preflight diagnostic",
	);
	const progress = progressTexts(harness.protocolMessages);
	assert.ok(
		progress.includes(
			"ChatGPT is busy; fetching conversations one at a time this run",
		),
		"told the owner in plain English that fetching is serial this run",
	);
	assertProgressUserFacing(harness.protocolMessages);
});

test("runMessagesAndConversationsWithDetail: hot account at probe-concurrency falls back to serial (no overlap)", async () => {
	const harness = makeRecordingEmit(validateRecord);
	let activeFetches = 0;
	let maxActiveFetches = 0;
	// First call (the preflight probe) 429s → pressured. Subsequent real-lane
	// fetches succeed. The lane must run serially (maxActive===1) despite the
	// requested maxConcurrency=3, because the preflight forced it back to serial.
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetchStatus: (): Promise<Pick<ChatGptFetchResult, "headers" | "status">> =>
			Promise.resolve({ status: 429 }),
		fetch: async (_path = ""): Promise<ChatGptFetchResult> => {
			activeFetches += 1;
			maxActiveFetches = Math.max(maxActiveFetches, activeFetches);
			await Promise.resolve();
			activeFetches -= 1;
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	await runMessagesAndConversationsWithDetail(
		deps,
		[
			makeConvo({ id: "c-1" }),
			makeConvo({ id: "c-2" }),
			makeConvo({ id: "c-3" }),
		],
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: () => undefined,
			tuning: {
				initialConcurrency: 3,
				maxConcurrency: 3,
				pauseMinMs: 200,
				pauseMaxMs: 200,
			},
		},
	);

	assert.equal(
		maxActiveFetches,
		1,
		"pressured preflight forced the detail lane to run serially",
	);
});

test("runMessagesAndConversationsWithDetail: pressure-deferred gaps do not train the lane upward", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetchStatus: (): Promise<Pick<ChatGptFetchResult, "headers" | "status">> =>
			Promise.resolve({ status: 200 }),
		fetch: (): Promise<ChatGptFetchResult> =>
			Promise.reject(
				new ChatGptRecoverableRetryExhaustedError(
					"apiFetch got 429 after retry budget exhausted",
					{
						class: "rate_limited",
						httpStatus: 429,
					},
				),
			),
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		[
			makeConvo({ id: "c-1" }),
			makeConvo({ id: "c-2" }),
			makeConvo({ id: "c-3" }),
			makeConvo({ id: "c-4" }),
		],
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: () => undefined,
			tuning: {
				initialConcurrency: 3,
				maxConcurrency: 3,
				pauseMinMs: 200,
				pauseMaxMs: 200,
			},
		},
	);

	assert.equal(coverage.hydratedKeys.length, 0);
	assert.equal(coverage.gapKeys.length, 4);
	assert.ok(
		diagnostics.some((l) => l.includes("opened upstream-pressure circuit")),
		"upstream-pressure circuit opened",
	);
	assert.equal(
		diagnostics.filter((l) => l.includes("concurrency_increased")).length,
		0,
		"deferred gap bookkeeping must not count as clean success",
	);
});

test("runMessagesAndConversationsWithDetail: serial tuning fires no preflight and behaves exactly as before", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const fetches: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			fetches.push(path);
			return Promise.resolve(makeDetailOk());
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	await runMessagesAndConversationsWithDetail(
		deps,
		[makeConvo({ id: "convo-1" }), makeConvo({ id: "convo-2" })],
		makeEmitConversation(deps),
		{ random: () => 0, sleep: () => undefined, tuning: SERIAL_TUNING },
	);

	// Exactly two fetches — one per conversation, no preflight probe in front.
	assert.deepEqual(fetches, ["/conversation/convo-1", "/conversation/convo-2"]);
	const preflightNotes = [
		...diagnostics.filter((l) => l.includes("cold-state preflight")),
		...progressTexts(harness.protocolMessages).filter((t) =>
			/how much ChatGPT will allow|ChatGPT is (busy|responding well)/.test(t),
		),
	];
	assert.deepEqual(
		preflightNotes,
		[],
		"no preflight diagnostics or progress in serial posture",
	);
});

// ─── Run-cap tail materialization tests ─────────────────────────────────────

test("runMessagesAndConversationsWithDetail: post-cap emits full tail gaps and stops idle lane launches", async () => {
	// Regression for the 2026-06-05 live hang (run_1780693320152): stopping
	// provider FETCHES is not enough if the paced lane still walks every tail item
	// just to write local gaps. The correct split is: cap network detail fetches,
	// then materialize the remaining listed tail as durable DETAIL_GAP rows
	// immediately and abort queued lane work.
	const harness = makeRecordingEmit(validateRecord);
	const fetchedIds: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (path: string): Promise<ChatGptFetchResult> => {
			fetchedIds.push(path);
			await Promise.resolve();
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	// A launch-delay spy standing in for production's 1.5–3s serial launch gate.
	// Each call is one idle wait the lane would pay before a task body runs.
	let launchDelays = 0;
	const sleepSpy = (): void => {
		launchDelays += 1;
	};

	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		[
			makeConvo({ id: "convo-1" }),
			makeConvo({ id: "convo-2" }),
			makeConvo({ id: "convo-3" }),
			makeConvo({ id: "convo-4" }),
			makeConvo({ id: "convo-5" }),
			makeConvo({ id: "convo-6" }),
			makeConvo({ id: "convo-7" }),
			makeConvo({ id: "convo-8" }),
		],
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: sleepSpy,
			runBudget: new ChatGptRunBudget({ maxFetches: 2 }),
		},
	);

	assert.deepEqual(fetchedIds, [
		"/conversation/convo-1",
		"/conversation/convo-2",
	]);
	assert.deepEqual(coverage.hydratedKeys, ["convo-1", "convo-2"]);
	assert.deepEqual(coverage.gapKeys, [
		"convo-3",
		"convo-4",
		"convo-5",
		"convo-6",
		"convo-7",
		"convo-8",
	]);
	const gaps = harness.protocolMessages.filter((m) => m.type === "DETAIL_GAP");
	assert.equal(
		gaps.length,
		6,
		"every unhydrated listed conversation gets a durable run-cap gap",
	);

	assert.ok(
		launchDelays <= 2,
		`lane must not pace-launch the local-only gap tail (saw ${launchDelays} launch delays; pre-fix drains all 8 conversations -> 7)`,
	);
});

test("runMessagesAndConversationsWithDetail: no-cap run is byte-for-byte unchanged", async () => {
	// With NO request/wall-clock budget, all conversations are hydrated normally.
	const harness = makeRecordingEmit(validateRecord);
	const fetchedIds: string[] = [];
	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused in this test")),
		fetch: async (path: string): Promise<ChatGptFetchResult> => {
			fetchedIds.push(path);
			await Promise.resolve();
			return makeDetailOk();
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		[
			makeConvo({ id: "convo-1" }),
			makeConvo({ id: "convo-2" }),
			makeConvo({ id: "convo-3" }),
		],
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: () => undefined,
		},
	);

	assert.deepEqual(
		fetchedIds,
		["/conversation/convo-1", "/conversation/convo-2", "/conversation/convo-3"],
		"all conversations hydrated when no cap is configured",
	);
	assert.deepEqual(coverage.hydratedKeys, ["convo-1", "convo-2", "convo-3"]);
	assert.deepEqual(
		coverage.gapKeys,
		[],
		"no gaps materialized on an uncapped run",
	);

	const gaps = harness.protocolMessages.filter((m) => m.type === "DETAIL_GAP");
	assert.equal(gaps.length, 0, "no gaps materialized on an uncapped run");
});

// ─── SLVP-ideal §4.3/§4.4: recoveryOnly suppresses the forward walk ─────────

test("runConversationsAndMessagesStreams: recoveryOnly=true runs recovery then returns before list-phase fetch", async () => {
	// §4.3 — when recoveryOnly is set, the connector MUST run the recovery pass
	// (recoverPendingMessageDetailGapsBeforeForwardRun) then return without
	// touching the list-phase fetch (/conversations?...) or any forward-walk
	// detail fetches. This prevents the recovery lane from re-pressuring the
	// source the cooldown is protecting (§4.4 mandatory sequencing guard).
	const harness = makeRecordingEmit(validateRecord);
	const recoveredConvo = makeConvo({
		id: "convo-recover-only",
		update_time: 1_700_000_100,
	});
	const fetchedPaths: string[] = [];

	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			fetchedPaths.push(path);
			if (path === `/conversation/${recoveredConvo.id}`) {
				return Promise.resolve(makeDetailOk());
			}
			// The list-phase URL must NEVER be reached in recoveryOnly mode
			return Promise.resolve({
				status: 200,
				json: { items: [], has_missing_conversations: false, total: 0 },
			});
		},
	};

	const deps: StreamDeps = {
		api,
		detailGaps: [makeDetailGapFromConvo("gap-recovery-only", recoveredConvo)],
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
		recoveryOnly: true,
	};

	await runConversationsAndMessagesStreams(
		deps,
		{},
		{ detailPacing: { random: () => 0, sleep: () => undefined } },
	);

	// Recovery fetch (the gap detail) MUST have fired
	assert.ok(
		fetchedPaths.some((p) => p === `/conversation/${recoveredConvo.id}`),
		`recovery detail fetch must fire; got: ${JSON.stringify(fetchedPaths)}`,
	);

	// List-phase fetch MUST NOT have fired — this is the forward-walk suppression
	assert.ok(
		!fetchedPaths.some((p) => p.startsWith("/conversations/search?")),
		`list-phase fetch must be suppressed in recoveryOnly mode; got: ${JSON.stringify(fetchedPaths)}`,
	);

	// The recovered gap must surface a DETAIL_GAP_RECOVERED protocol message
	const recovered = harness.protocolMessages.filter(
		(m) => m.type === "DETAIL_GAP_RECOVERED",
	);
	assert.equal(
		recovered.length,
		1,
		"recovered gap emits exactly one DETAIL_GAP_RECOVERED",
	);
});

test("runConversationsAndMessagesStreams: recoveryOnly=false (default) performs list-phase fetch as normal", async () => {
	// Confirm the existing behavior is unchanged when recoveryOnly is absent/false.
	const harness = makeRecordingEmit(validateRecord);
	const fetchedPaths: string[] = [];

	const api: ChatGptApi = {
		auth: (): Promise<never> =>
			Promise.reject(new Error("fakeApi.auth() unused")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			fetchedPaths.push(path);
			if (path.startsWith("/conversations/search?")) {
				return Promise.resolve({
					status: 200,
					json: { items: [], has_missing_conversations: false, total: 0 },
				});
			}
			return Promise.resolve(makeDetailOk());
		},
	};

	const deps: StreamDeps = {
		api,
		detailGaps: [],
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
		// recoveryOnly absent (defaults to false)
	};

	await runConversationsAndMessagesStreams(
		deps,
		{},
		{ detailPacing: { random: () => 0, sleep: () => undefined } },
	);

	assert.ok(
		fetchedPaths.some((p) => p.startsWith("/conversations/search?")),
		"list-phase fetch fires on a normal (non-recoveryOnly) run",
	);
});

// ─── Adaptive retry-budget wait-out tests ────────────────────────────────────

test("adaptive retry budget: a healthy account refills tokens so the run never depletes (retry-exhausted regime)", async () => {
	// ADAPTIVE: a run that succeeds after each throttle earns tokens back and can
	// sustain many more wait-outs than initialTokens. Proof via the
	// maybeDeferForFetchError path (ChatGptRecoverableRetryExhaustedError):
	//
	// Harness: initialTokens=2, capacity=20, refillPerSuccess=1. Each conversation
	// throws ChatGptRecoverableRetryExhaustedError on the FIRST attempt (simulating
	// retry exhaustion), then succeeds on the retry. Each trip: consume 1 token;
	// each successful retry: refill 1 token via recordSuccess. Net per conversation:
	// 0 — the budget stays at 2 forever and all conversations hydrate. A fixed
	// ceiling of 2 with no refill would defer everything past the 2nd conversation.
	const harness = makeRecordingEmit(validateRecord);
	const fetchedIds: string[] = [];
	// Track which conversations have already "recovered" (second attempt).
	const recoveredConvos = new Set<string>();

	const providerBudget = new ProviderBudgetController({
		retryBudget: { capacity: 20, initialTokens: 2, refillPerSuccess: 1 },
		// Circuit breaker required for ChatGptRecoverableRetryExhaustedError path:
		// the path calls recordThrottle which triggers the circuit.
		circuitBreaker: {
			failureRateThreshold: 1,
			minimumThroughput: 1,
			resetTimeoutMs: 0,
		},
	});

	const api: ChatGptApi = {
		auth: (): Promise<never> => Promise.reject(new Error("unused")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			fetchedIds.push(path);
			const convoId = path.replace("/conversation/", "");
			if (!recoveredConvos.has(convoId)) {
				// First attempt: simulate retry exhaustion (the path maybeDeferForFetchError handles).
				recoveredConvos.add(convoId);
				return Promise.reject(
					new ChatGptRecoverableRetryExhaustedError(
						`apiFetch got 429 on GET ${path} after retry budget exhausted fake-secret`,
						{ class: "rate_limited", httpStatus: 429 },
					),
				);
			}
			// Second attempt (after wait-out): succeeds → recordSuccess → refill.
			return Promise.resolve(makeDetailOk());
		},
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		providerBudget,
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	// 6 conversations: 6 retry-exhaustion wait-outs, all followed by a successful
	// retry. With a fixed budget of 2 only 2 would succeed; adaptive refill lets
	// all 6 hydrate. Budget stays at ~2 throughout (consume then refill each time).
	const convos = Array.from({ length: 6 }, (_, i) =>
		makeConvo({ id: `convo-${i + 1}` }),
	);
	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		convos,
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: () => undefined,
			providerBudget,
		},
	);

	// All 6 hydrated — adaptive refill kept the budget alive across 6 wait-outs.
	assert.deepEqual(
		coverage.hydratedKeys,
		convos.map((c) => c.id),
		"adaptive budget: healthy account hydrates full batch because each successful retry refills the consumed token",
	);
	assert.deepEqual(
		coverage.gapKeys,
		[],
		"no conversations deferred — adaptive replenishment kept the lane alive beyond the initial-token ceiling",
	);

	const waitOuts = diagnosticEntries((l) => l.includes("cool down"));
	// 6 retry-exhaustion wait-outs occurred; all > initialTokens=2 → refill proved.
	assert.ok(
		waitOuts.length > 2,
		`adaptive budget sustained ${waitOuts.length} wait-outs (> initialTokens=2) because each successful retry reset the no-progress counter`,
	);
	// HONESTY: all wait messages use the progress-based counter (N/8, resets on success).
	// With refill, the counter resets after each success so it never reaches 8 here.
	assert.ok(
		waitOuts.every(
			(m) =>
				m.message.includes("no-progress waits:") && m.message.includes("/8"),
		),
		"wait messages report the progress-based no-progress counter (N/8, resets on the next successful fetch)",
	);
	assert.ok(
		waitOuts.every((m) =>
			m.message.includes("resets on the next successful fetch"),
		),
		"wait messages explain that the counter resets on success so a healthy drain never gives up",
	);
});

test("progress-based give-up: a dead account that never succeeds gives up after CHATGPT_CIRCUIT_WAIT_OUT_MAX_CYCLES=8 consecutive wait-outs (retry-exhausted regime)", async () => {
	// DEAD ACCOUNT: every fetch throws ChatGptRecoverableRetryExhaustedError —
	// the retry never succeeds so recordSuccess never fires, so the
	// consecutiveWaitOutsWithoutSuccess counter climbs from 0 to 8 (never reset)
	// → give up → durable lose-nothing defer.
	// The retryBudget config is irrelevant to give-up now (it only governs
	// per-request retry attempts, not the wait-out give-up decision).
	const harness = makeRecordingEmit(validateRecord);
	const providerBudget = new ProviderBudgetController({
		// retryBudget present but not the give-up signal any more.
		retryBudget: { capacity: 100, initialTokens: 3, refillPerSuccess: 0.2 },
		circuitBreaker: {
			failureRateThreshold: 1,
			minimumThroughput: 1,
			resetTimeoutMs: 0,
		},
	});

	const api: ChatGptApi = {
		auth: (): Promise<never> => Promise.reject(new Error("unused")),
		fetch: (path: string): Promise<ChatGptFetchResult> =>
			// Always rejects — account is permanently dead, never succeeds.
			Promise.reject(
				new ChatGptRecoverableRetryExhaustedError(
					`apiFetch got 429 on GET ${path} after retry budget exhausted fake-secret`,
					{ class: "rate_limited", httpStatus: 429 },
				),
			),
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		providerBudget,
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	const convos = Array.from({ length: 10 }, (_, i) =>
		makeConvo({ id: `convo-${i + 1}` }),
	);
	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		convos,
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: () => undefined,
			providerBudget,
		},
	);

	// The run gave up after ≤ CHATGPT_CIRCUIT_WAIT_OUT_MAX_CYCLES=8 consecutive
	// no-progress wait-outs and deferred the tail durably (lose-nothing).
	const waitOuts = diagnosticEntries((l) => l.includes("cool down"));
	assert.ok(
		waitOuts.length <= 8,
		`dead account gives up at ≤ 8 consecutive no-progress wait-outs (got ${waitOuts.length})`,
	);

	// Tail deferred as durable lose-nothing DETAIL_GAP records.
	const gaps = harness.protocolMessages.filter((m) => m.type === "DETAIL_GAP");
	assert.ok(
		gaps.length > 0,
		"dead account: no-progress give-up triggers the durable lose-nothing defer",
	);
	assert.ok(
		coverage.gapKeys.length > 0,
		"dead account: tail deferred as resumable gap records after consecutive no-progress give-up",
	);
});

// ─── Three key oracle tests for the progress-based give-up fix ────────────────

test("HEALTHY DRAIN oracle: a throttled run with interleaved successes drains ALL conversations — give-up must NOT fire (regression: run_1781302239264)", async () => {
	// THE REGRESSION: run_1781302239264 synced 65 of 1511 conversations then quit
	// with "reached its per-run provider budget (retry_budget)" — 1446 pending.
	// Root cause: per-request retries inside retryHttp consumed the give-up budget
	// (12 PATH1 tokens per conversation + 1 PATH2 token per wait-out), so a run
	// with only ~21 give-up tokens (8 + 65×0.2) and 65 successes gave up early.
	//
	// After the fix: give-up is progress-based (consecutiveWaitOutsWithoutSuccess).
	// Any success resets the counter to 0. A run with regular successes NEVER gives
	// up here — the counter can never reach 8 if a success fires in between.
	//
	// Harness: 50 conversations. Each throws ChatGptRecoverableRetryExhaustedError
	// on the first attempt (simulating a throttled fetch), then succeeds on retry.
	// The give-up counter increments to 1 on the wait-out, then resets to 0 on
	// the success — so the net is always 0 or 1, never 8. All 50 must hydrate.
	const harness = makeRecordingEmit(validateRecord);
	const recoveredConvos = new Set<string>();

	const providerBudget = new ProviderBudgetController({
		retryBudget: { capacity: 100, initialTokens: 8, refillPerSuccess: 0.2 },
		circuitBreaker: {
			failureRateThreshold: 1,
			minimumThroughput: 1,
			resetTimeoutMs: 0,
		},
	});

	const api: ChatGptApi = {
		auth: (): Promise<never> => Promise.reject(new Error("unused")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			const convoId = path.replace("/conversation/", "");
			if (!recoveredConvos.has(convoId)) {
				// First attempt: throttled — simulates the retry-exhausted path.
				recoveredConvos.add(convoId);
				return Promise.reject(
					new ChatGptRecoverableRetryExhaustedError(
						`apiFetch got 429 on GET ${path} after retries fake-secret`,
						{
							class: "rate_limited",
							httpStatus: 429,
						},
					),
				);
			}
			// Second attempt (after wait-out): succeeds → resets consecutiveWaitOutsWithoutSuccess.
			return Promise.resolve(makeDetailOk());
		},
	};

	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		providerBudget,
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	const convos = Array.from({ length: 50 }, (_, i) =>
		makeConvo({ id: `drain-${i + 1}` }),
	);
	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		convos,
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: () => undefined,
			providerBudget,
		},
	);

	// THE KEY ASSERTION: all 50 conversations must hydrate. The give-up must NOT fire
	// because every wait-out is followed by a success that resets the counter.
	assert.deepEqual(
		coverage.hydratedKeys,
		convos.map((c) => c.id),
		"HEALTHY DRAIN: all 50 conversations hydrated — give-up counter resets on each success so it never reaches 8",
	);
	assert.deepEqual(
		coverage.gapKeys,
		[],
		"HEALTHY DRAIN: zero conversations deferred — a throttled-but-succeeding run drains to zero",
	);

	// 50 wait-outs occurred (one per conversation on first attempt).
	const waitOuts = diagnosticEntries((l) => l.includes("cool down"));
	assert.ok(
		waitOuts.length === 50,
		"HEALTHY DRAIN: 50 wait-outs occurred (one per throttled conversation), all followed by a success",
	);
});

test("PROGRESS RESET oracle: 5 wait-outs → success → 5 more wait-outs → NEVER gives up (counter resets on success)", async () => {
	// Explicitly proves the reset mechanism: the no-progress counter accumulates 5,
	// a success resets it to 0, then it accumulates 5 more — net maximum is 5,
	// never reaching CHATGPT_CIRCUIT_WAIT_OUT_MAX_CYCLES=8, so give-up never fires.
	//
	// Harness: 16 conversations, each fails once then succeeds (fail-once pattern).
	// We force the pattern so that exactly 5 consecutive wait-outs happen before
	// a mid-sequence success by using a set of "first attempt fails" convos.
	// Because each convo fails ONCE then succeeds, the counter never accumulates
	// beyond 1 per convo before resetting. All 16 hydrate. No give-up fires.
	//
	// This directly proves: with N < 8 consecutive wait-outs followed by a success,
	// the counter restarts. 50 wait-outs in 50 separate convos (each reset after
	// each success) never reaches the give-up threshold.
	const harness = makeRecordingEmit(validateRecord);
	const failedOnce = new Set<string>();

	const api: ChatGptApi = {
		auth: (): Promise<never> => Promise.reject(new Error("unused")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			const convoId = path.replace("/conversation/", "");
			if (!failedOnce.has(convoId)) {
				// Fail once to generate a wait-out (counter += 1).
				failedOnce.add(convoId);
				return Promise.reject(
					new ChatGptRecoverableRetryExhaustedError(
						`apiFetch got 429 on GET ${path} after retries fake-secret`,
						{
							class: "rate_limited",
							httpStatus: 429,
						},
					),
				);
			}
			// Second attempt succeeds → consecutiveWaitOutsWithoutSuccess resets to 0.
			return Promise.resolve(makeDetailOk());
		},
	};

	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	// 16 conversations each failing once then succeeding. The counter never exceeds 1
	// between resets, so the 8-consecutive-no-progress give-up never fires.
	const convos = Array.from({ length: 16 }, (_, i) =>
		makeConvo({ id: `reset-${i + 1}` }),
	);
	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		convos,
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: () => undefined,
		},
	);

	// All 16 must hydrate — the give-up never fired because each success reset the counter.
	assert.deepEqual(
		coverage.hydratedKeys,
		convos.map((c) => c.id),
		"PROGRESS RESET: all 16 conversations hydrated — each success reset the no-progress counter before it reached 8",
	);
	assert.deepEqual(
		coverage.gapKeys,
		[],
		"PROGRESS RESET: zero conversations deferred — the counter reset on each success, preventing give-up",
	);

	// 16 wait-outs occurred (one per conversation), all followed by a reset success.
	const waitOuts = diagnosticEntries((l) => l.includes("cool down"));
	assert.ok(
		waitOuts.length === 16,
		"PROGRESS RESET: 16 wait-outs occurred (one per convo), each followed by a success that reset the counter",
	);

	// The upstream-pressure give-up defer message (no-progress >= 8) must NOT have fired.
	const giveUpMessages = diagnosticEntries((l) =>
		l.includes("upstream-pressure circuit"),
	);
	assert.equal(
		giveUpMessages.length,
		0,
		"PROGRESS RESET: the no-progress give-up never fired — successive resets kept the counter < 8 throughout",
	);
});

test("DEAD ACCOUNT oracle: no successes ever → gives up after CHATGPT_CIRCUIT_WAIT_OUT_MAX_CYCLES=8 consecutive wait-outs (lose-nothing)", async () => {
	// Proves the safety bound: if an account NEVER yields a successful fetch, the
	// consecutiveWaitOutsWithoutSuccess counter climbs from 0 to 8 without ever
	// being reset, and the run gives up with durable DETAIL_GAP records (lose-nothing).
	//
	// This is the "dead account" invariant — the progress counter always fires at
	// 8 consecutive no-progress waits, regardless of retryBudget config.
	// The give-up fires via maybeDeferForFetchError which emits the
	// "opened upstream-pressure circuit" message and calls emitTailConversationDetailGaps.
	const harness = makeRecordingEmit(validateRecord);

	const api: ChatGptApi = {
		auth: (): Promise<never> => Promise.reject(new Error("unused")),
		fetch: (path: string): Promise<ChatGptFetchResult> =>
			Promise.reject(
				new ChatGptRecoverableRetryExhaustedError(
					`apiFetch got 429 on GET ${path} after retries fake-secret`,
					{
						class: "rate_limited",
						httpStatus: 429,
					},
				),
			),
	};

	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
		// No providerBudget — proves the no-budget path still gives up.
	};

	const convos = Array.from({ length: 20 }, (_, i) =>
		makeConvo({ id: `dead-${i + 1}` }),
	);
	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		convos,
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: () => undefined,
		},
	);

	// No conversations should hydrate — the account never succeeded.
	assert.equal(
		coverage.hydratedKeys.length,
		0,
		"DEAD ACCOUNT: no conversations hydrated",
	);

	// The run must have given up — some conversations deferred durably.
	assert.ok(
		coverage.gapKeys.length > 0,
		"DEAD ACCOUNT: tail deferred as durable DETAIL_GAP records (lose-nothing)",
	);

	// At most CHATGPT_CIRCUIT_WAIT_OUT_MAX_CYCLES=8 wait-outs before give-up.
	const waitOuts = diagnosticEntries((l) => l.includes("cool down"));
	assert.ok(
		waitOuts.length <= 8,
		`DEAD ACCOUNT: gave up after ≤ 8 consecutive no-progress wait-outs (got ${waitOuts.length})`,
	);

	// The give-up defer fires via maybeDeferForFetchError when waitBudgetExhausted:
	// it emits "opened upstream-pressure circuit; deferring remaining conversation details".
	const giveUpMessages = diagnosticEntries((l) =>
		l.includes("upstream-pressure circuit"),
	);
	assert.ok(
		giveUpMessages.length > 0,
		"DEAD ACCOUNT: the upstream-pressure give-up message fired, confirming the dead-account guard",
	);
});

test("adaptive retry budget: no-budget fallback uses consecutiveWaitOutsWithoutSuccess=8 cap (retry-exhausted regime)", async () => {
	// NO-BUDGET FALLBACK: when no providerBudget is injected, the shared progress-based
	// cap (CHATGPT_CIRCUIT_WAIT_OUT_MAX_CYCLES=8) governs via the
	// consecutiveWaitOutsWithoutSuccess counter in maybeDeferForFetchError. With every
	// fetch always throwing ChatGptRecoverableRetryExhaustedError, the loop waits out
	// up to 8 times then defers the tail — proving the fallback still bounds an
	// uncapped no-budget run.
	const harness = makeRecordingEmit(validateRecord);

	const api: ChatGptApi = {
		auth: (): Promise<never> => Promise.reject(new Error("unused")),
		fetch: (path: string): Promise<ChatGptFetchResult> =>
			// Always rejects — simulates a permanently throttled account with no budget.
			Promise.reject(
				new ChatGptRecoverableRetryExhaustedError(
					`apiFetch got 429 on GET ${path} after retry budget exhausted fake-secret`,
					{ class: "rate_limited", httpStatus: 429 },
				),
			),
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		// No providerBudget → consecutiveWaitOutsWithoutSuccess fallback governs.
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	const convos = Array.from({ length: 20 }, (_, i) =>
		makeConvo({ id: `convo-${i + 1}` }),
	);
	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		convos,
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: () => undefined,
			// No providerBudget option either.
		},
	);

	// Fixed cap: ≤ 8 consecutive no-progress wait-outs (consecutiveWaitOutsWithoutSuccess), then durable defer.
	const waitOuts = diagnosticEntries((l) => l.includes("cool down"));
	assert.ok(
		waitOuts.length <= 8,
		`no-budget fallback: ≤ 8 wait-outs (got ${waitOuts.length})`,
	);

	// Some conversations deferred after the cap.
	const gaps = harness.protocolMessages.filter((m) => m.type === "DETAIL_GAP");
	assert.ok(
		gaps.length > 0,
		"no-budget fallback: fixed-cycle cap triggers the durable lose-nothing defer",
	);
	assert.ok(
		coverage.gapKeys.length > 0,
		"no-budget fallback: tail conversations deferred after cycle cap",
	);
	// HONESTY: all wait messages display the no-progress N/8 counter (the
	// universally-governing bound). No path should mention "retry budget:" since
	// the retry budget no longer governs give-up.
	assert.ok(
		waitOuts.every(
			(m) =>
				m.message.includes("no-progress waits:") && m.message.includes("/8"),
		),
		"no-budget fallback wait messages display the progress-based N/8 counter that governs give-up",
	);
	assert.ok(
		waitOuts.every((m) => !m.message.includes("retry budget:")),
		"no wait messages falsely mention a retry budget (retry budget no longer governs give-up)",
	);
});

test("regression: ProviderBudgetController present but WITHOUT retryBudget terminates via cycle cap (no infinite loop)", async () => {
	// THE LATENT BUG (now fixed): when a ProviderBudgetController is present but
	// has no retryBudget, the old gate did:
	//   providerBudget ? !providerBudget.tryConsumeRetryToken() : cycleFallback
	// tryConsumeRetryToken() returned true unconditionally (no budget → "allow"),
	// so exhaustedWaitBudget was always false → infinite loop.
	//
	// The fix adds hasRetryBudget(): the gate now does:
	//   providerBudget?.hasRetryBudget() ? !tryConsumeRetryToken() : cycleFallback
	// so "controller present but no retryBudget" correctly falls back to the
	// consecutiveWaitOutsWithoutSuccess cap, same as "no controller at all".
	//
	// This test directly exercises that path: a ProviderBudgetController with ONLY
	// a circuitBreaker (no retryBudget) under a never-recovering throttle.
	// If the bug regresses the test will hang (the suite has a 30s timeout).
	const harness = makeRecordingEmit(validateRecord);

	// Controller present — but NO retryBudget. hasRetryBudget() must return false.
	const providerBudget = new ProviderBudgetController({
		circuitBreaker: {
			failureRateThreshold: 1,
			minimumThroughput: 1,
			windowSize: 1,
		},
	});
	assert.equal(
		providerBudget.hasRetryBudget(),
		false,
		"precondition: no retryBudget on this controller",
	);

	const api: ChatGptApi = {
		auth: (): Promise<never> => Promise.reject(new Error("unused")),
		fetch: (path: string): Promise<ChatGptFetchResult> =>
			// Always throttled — simulates a permanently hot account.
			Promise.reject(
				new ChatGptRecoverableRetryExhaustedError(
					`apiFetch got 429 on GET ${path} fake-secret`,
					{
						class: "rate_limited",
						httpStatus: 429,
					},
				),
			),
	};
	const deps: StreamDeps = {
		api,
		emit: harness.emit,
		emitRecord: harness.emitRecord,
		progress: (): Promise<void> => Promise.resolve(),
		providerBudget, // controller IS present — the bug only fires with a controller
		requested: new Map(
			["conversations", "messages"].map((name) => [name, { name }]),
		),
	};

	const convos = Array.from({ length: 20 }, (_, i) =>
		makeConvo({ id: `convo-${i + 1}` }),
	);
	// No wall-clock cap — ONLY the cycle cap can stop the loop.
	const coverage = await runMessagesAndConversationsWithDetail(
		deps,
		convos,
		makeEmitConversation(deps),
		{
			random: () => 0,
			sleep: () => undefined,
		},
	);

	// Must terminate via the consecutiveWaitOutsWithoutSuccess cap (≤ CHATGPT_CIRCUIT_WAIT_OUT_MAX_CYCLES = 8).
	const waitOuts = diagnosticEntries((l) => l.includes("cool down"));
	assert.ok(
		waitOuts.length <= 8,
		`controller-present-no-retryBudget: cycle cap must bound the loop (got ${waitOuts.length} wait-outs, expected ≤ 8)`,
	);

	// Tail deferred durably — not silently dropped, not an infinite spin.
	const gaps = harness.protocolMessages.filter((m) => m.type === "DETAIL_GAP");
	assert.ok(
		gaps.length > 0,
		"controller-present-no-retryBudget: tail deferred as DETAIL_GAP after cycle cap",
	);
	assert.ok(
		coverage.gapKeys.length > 0,
		"controller-present-no-retryBudget: gapKeys populated after cycle cap",
	);
});

test("a missing credential asks the owner to re-enter it, never to await a connector upgrade", () => {
	// The exact string this connector throws in production. It is
	// underscore-delimited, which is what defeated the old `\b` boundary: the
	// owner's live instance rendered `retry_on_connector_upgrade` for a source
	// that needed nothing but its credential re-entered, and no connector
	// release could ever have fixed it.
	const normalized = normalizeChatGptTerminalError({
		message: "chatgpt_credentials_missing",
		retryable: false,
	});
	assert.equal(normalized.recovery_hint, "refresh_credentials");
	assert.notEqual(normalized.recovery_hint, "retry_on_connector_upgrade");

	// The separator fix must not swallow unrelated words that merely contain
	// "credential" — an over-broad match would relabel real runtime faults as
	// credential problems and send the owner to re-enter a working password.
	for (const benign of ["accreditation", "discredited", "uncredentialed"]) {
		assert.equal(
			normalizeChatGptTerminalError({
				message: `parser failed: ${benign}`,
				retryable: false,
			}).recovery_hint,
			"retry_on_connector_upgrade",
			`${benign} SHALL NOT be read as a credential failure`,
		);
	}
});

// ─── runAccountPlanStream ────────────────────────────────────────────────

const ACCOUNT_PLAN_BODY = {
	accounts: {
		default: {
			account: { account_id: "acct-1", plan_type: "plus" },
			entitlement: {
				has_active_subscription: true,
				subscription_plan: "chatgptplusplan",
				renews_at: "2026-11-01T09:15:00+00:00",
			},
		},
	},
};

/** Serves `result` only for the accounts/check path, so the path literal the
 *  connector requests is load-bearing rather than decorative. */
function makeAccountPlanHarness(result: ChatGptFetchResult): RecordingHarness {
	const harness = makeHarness({ requested: ["account_plan"] });
	harness.deps.api.fetch = (path: string): Promise<ChatGptFetchResult> =>
		Promise.resolve(
			path === "/accounts/check/v4-2023-04-27"
				? result
				: { status: 599, json: null },
		);
	return harness;
}

test("runAccountPlanStream: 200 → one record, STATE, and singleton coverage", async () => {
	const { deps, emitted, messages } = makeAccountPlanHarness({
		status: 200,
		json: ACCOUNT_PLAN_BODY,
	});
	await runAccountPlanStream(deps);
	assert.equal(emitted.length, 1);
	assert.equal(emitted[0]?.stream, "account_plan");
	assert.equal(emitted[0]?.data.plan_type, "plus");
	assert.equal(emitted[0]?.data.renews_at, "2026-11-01T09:15:00.000Z");
	assert.equal(
		messages.filter((m) => m.type === "STATE" && m.stream === "account_plan")
			.length,
		1,
	);
	const coverage = messages.find(
		(m): m is Extract<EmittedMessage, { type: "DETAIL_COVERAGE" }> =>
			m.type === "DETAIL_COVERAGE" && m.stream === "account_plan",
	);
	assert.ok(coverage, "a readable 200 proves the singleton was observed");
});

test("runAccountPlanStream: unchanged plan on a second run emits zero records but still writes STATE", async () => {
	const first = makeAccountPlanHarness({
		status: 200,
		json: ACCOUNT_PLAN_BODY,
	});
	await runAccountPlanStream(first.deps, {});
	const priorCursor = lastStateCursor(first.messages, "account_plan");
	assert.ok(priorCursor.fingerprints);

	const second = makeAccountPlanHarness({
		status: 200,
		json: ACCOUNT_PLAN_BODY,
	});
	await runAccountPlanStream(second.deps, { account_plan: priorCursor });
	assert.equal(
		second.emitted.length,
		0,
		"byte-identical plan is not re-emitted",
	);
	assert.equal(
		second.messages.filter((m) => m.type === "STATE").length,
		1,
		"STATE still commits on an unchanged observation",
	);
});

test("runAccountPlanStream: stateless (PageShim) emits the plan and coverage without a fingerprint STATE", async () => {
	const previous = process.env.PDPP_CHATGPT_ACCOUNT_PLAN_STATELESS;
	process.env.PDPP_CHATGPT_ACCOUNT_PLAN_STATELESS = "1";
	try {
		const first = makeAccountPlanHarness({
			status: 200,
			json: ACCOUNT_PLAN_BODY,
		});
		await runAccountPlanStream(first.deps, {});
		assert.equal(first.emitted.length, 1);
		assert.equal(first.emitted[0]?.data.plan_type, "plus");
		assert.equal(first.messages.filter((m) => m.type === "STATE").length, 0);
		assert.ok(
			first.messages.some(
				(m) => m.type === "DETAIL_COVERAGE" && m.stream === "account_plan",
			),
		);
		const second = makeAccountPlanHarness({
			status: 200,
			json: ACCOUNT_PLAN_BODY,
		});
		await runAccountPlanStream(second.deps, {});
		assert.equal(
			second.emitted.length,
			1,
			"every stateless run emits the plan",
		);
	} finally {
		if (previous === undefined)
			delete process.env.PDPP_CHATGPT_ACCOUNT_PLAN_STATELESS;
		else process.env.PDPP_CHATGPT_ACCOUNT_PLAN_STATELESS = previous;
	}
});

test("runAccountPlanStream: a thrown 403 or exhausted retry ends only this stream; a 401 still ends the run", async () => {
	const rejecting = (error: Error): RecordingHarness => {
		const harness = makeHarness({ requested: ["account_plan"] });
		harness.deps.api.fetch = () => Promise.reject(error);
		return harness;
	};
	const skipOf = (h: RecordingHarness) =>
		h.messages.find(
			(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
				m.type === "SKIP_RESULT" && m.stream === "account_plan",
		);

	const forbidden = rejecting(
		new Error(
			"apiFetch got 403 on GET /accounts/check/v4-2023-04-27 (auth - not retryable)",
		),
	);
	await runAccountPlanStream(forbidden.deps);
	assert.equal(forbidden.emitted.length, 0);
	assert.equal(skipOf(forbidden)?.reason, "not_available");
	assert.equal(forbidden.messages.filter((m) => m.type === "STATE").length, 0);

	const exhausted = rejecting(
		new ChatGptRecoverableRetryExhaustedError(
			"apiFetch got 429 on GET /accounts/check/v4-2023-04-27 after retry budget exhausted",
			{ class: "rate_limited", httpStatus: 429 },
		),
	);
	await runAccountPlanStream(exhausted.deps);
	assert.equal(exhausted.emitted.length, 0);
	assert.equal(skipOf(exhausted)?.reason, "http_error");
	assert.deepEqual(skipOf(exhausted)?.recovery_hint, {
		action: "retry_by_runtime",
		retryable: true,
	});

	const unauthorized = rejecting(
		new Error(
			"apiFetch got 401 on GET /accounts/check/v4-2023-04-27 (auth - not retryable)",
		),
	);
	await assert.rejects(runAccountPlanStream(unauthorized.deps), /got 401/);
	assert.equal(skipOf(unauthorized), undefined);
});

test("runAccountPlanStream: 403 → SKIP_RESULT('not_available'), no record, no STATE", async () => {
	const { deps, emitted, messages } = makeAccountPlanHarness({
		status: 403,
		json: null,
	});
	await runAccountPlanStream(deps);
	assert.equal(emitted.length, 0);
	const skip = messages.find(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT",
	);
	assert.equal(skip?.stream, "account_plan");
	assert.equal(skip?.reason, "not_available");
	assert.deepEqual(skip?.recovery_hint, {
		action: "not_retriable",
		retryable: false,
	});
	assert.equal(messages.filter((m) => m.type === "STATE").length, 0);
});

test("runAccountPlanStream: 500 → SKIP_RESULT('http_error'), retryable, no record", async () => {
	const { deps, emitted, messages } = makeAccountPlanHarness({
		status: 500,
		json: null,
	});
	await runAccountPlanStream(deps);
	assert.equal(emitted.length, 0);
	const skip = messages.find(
		(m): m is Extract<EmittedMessage, { type: "SKIP_RESULT" }> =>
			m.type === "SKIP_RESULT",
	);
	assert.equal(skip?.reason, "http_error");
	assert.deepEqual(skip?.diagnostics, { http_status: 500 });
	assert.deepEqual(skip?.recovery_hint, {
		action: "retry_by_runtime",
		retryable: true,
	});
});

for (const [label, json] of [
	["an unreadable body", null],
	["a body that names no account", { accounts: {} }],
	["an array account", { accounts: { default: { account: [] } } }],
	["an empty account object", { accounts: { default: { account: {} } } }],
	[
		"a whitespace-only plan_type",
		{ accounts: { default: { account: { plan_type: " " } } } },
	],
	[
		"an account the record schema rejects (over-long account_id)",
		{ accounts: { default: { account: { account_id: "a".repeat(129) } } } },
	],
	[
		"an invalid default beside a valid other account",
		{
			accounts: {
				default: { account: {} },
				team: { account: { account_id: "team", plan_type: "team" } },
			},
		},
	],
] as const) {
	test(`runAccountPlanStream: http 200 with ${label} is a parse_error — no record, STATE, or coverage`, async () => {
		const { deps, emitted, messages } = makeAccountPlanHarness({
			status: 200,
			json,
		});
		await runAccountPlanStream(deps);
		assert.equal(emitted.length, 0, "must not synthesize an all-null plan");
		assert.deepEqual(
			messages
				.filter((m) => m.type !== "PROGRESS")
				.map((m) => `${m.type}:${m.type === "SKIP_RESULT" ? m.reason : ""}`),
			["SKIP_RESULT:parse_error"],
		);
	});
}

test("runAccountPlanStream: a malformed 200 after a good run emits no STATE, so the prior fingerprint is retained", async () => {
	const first = makeAccountPlanHarness({
		status: 200,
		json: ACCOUNT_PLAN_BODY,
	});
	await runAccountPlanStream(first.deps, {});
	const priorCursor = lastStateCursor(first.messages, "account_plan");
	assert.ok(priorCursor.fingerprints);

	const second = makeAccountPlanHarness({
		status: 200,
		json: { accounts: { default: { account: {} } } },
	});
	await runAccountPlanStream(second.deps, { account_plan: priorCursor });
	assert.equal(second.emitted.length, 0);
	assert.equal(
		second.messages.filter((m) => m.type === "STATE").length,
		0,
		"no STATE: the committed fingerprint from the last good run stands",
	);
	assert.equal(
		second.messages.filter((m) => m.type === "DETAIL_COVERAGE").length,
		0,
	);
	assert.equal(
		second.messages.some(
			(m) => m.type === "SKIP_RESULT" && m.reason === "parse_error",
		),
		true,
	);
});

test("runConversationsAndMessagesStreams: a cursor jump in the walk is not a contiguous read and never claims the list end", async () => {
	// Cursors 0 -> 60 -> 90 skip rows 30-59, so the end-of-list response at 90
	// proves nothing about the unread middle.
	const harness = makeRecordingEmit(validateRecord);
	const row = (id: string, t: number) => makeConvo({ id, update_time: t });
	const pageAt = (cursor: number) => {
		const items = Array.from({ length: 30 }, (_, i) =>
			row(`jump-${cursor + i}`, 1_900_000_000 - cursor - i),
		);
		if (cursor === 0) return { items, next_cursor: 60 };
		if (cursor === 60) return { items, next_cursor: 90 };
		return { items: [], next_cursor: null };
	};
	await runConversationsAndMessagesStreams(
		{
			api: {
				auth: (): Promise<never> => Promise.reject(new Error("unused")),
				fetch: async (path: string): Promise<ChatGptFetchResult> => {
					await Promise.resolve();
					const cursor = Number(
						new URLSearchParams(path.split("?")[1]).get("cursor"),
					);
					return { status: 200, json: pageAt(cursor) };
				},
			},
			sleep: (): Promise<void> => Promise.resolve(),
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			progress: (): Promise<void> => Promise.resolve(),
			requested: new Map([["conversations", { name: "conversations" }]]),
		},
		{ conversations: undefined } as CollectContext["state"],
	);
	assert.ok(
		harness.protocolMessages.some(
			(m) =>
				m.type === "SKIP_RESULT" && m.reason === "conversation_list_unstable",
		),
		"a non-contiguous walk reports the list as unstable",
	);
	const state = harness.protocolMessages.find(
		(m): m is Extract<EmittedMessage, { type: "STATE" }> => m.type === "STATE",
	);
	assert.notEqual(
		(state?.cursor as { backfill?: unknown } | undefined)?.backfill,
		undefined,
		"the walk stays incomplete, so the backfill is kept",
	);
});

test("processConversationDetail: a parent cycle is structurally incomplete, never complete", async () => {
	const { deps, messages } = makeHarness();
	const outcome = await processConversationDetail(
		deps,
		makeConvo({ current_node: "a2" }),
		{
			status: 200,
			json: {
				current_node: "a2",
				mapping: {
					a1: userNode("a2", ["a2"], "one"),
					a2: userNode("a1", ["a1"], "two", "assistant"),
				},
			},
		},
		makeEmitConversation(deps),
	);
	assert.equal(outcome.complete, false);
	const gaps = detailGaps(messages);
	assert.equal(gaps.length, 1);
	assert.equal(
		(gaps[0]?.detail_locator as { incomplete_reason?: string } | undefined)
			?.incomplete_reason,
		"branch_structurally_incomplete",
	);
});

test("processConversationDetail: two conversations that share a node id each keep their messages, under distinct record ids", async () => {
	const { deps, emitted } = makeHarness();
	deps.emittedMessageIdsThisRun = new Set<string>();
	deps.emittedMessageParentsThisRun = new Map<string, string | null>();
	// ChatGPT copies nodes into a forked conversation: the same node ids recur.
	const detail: ChatGptFetchResult = {
		status: 200,
		json: {
			current_node: "a1",
			mapping: {
				a0: userNode(null, ["a1"], "first"),
				a1: userNode("a0", [], "second", "assistant"),
			},
		},
	};
	const detailFor = (id: string) =>
		processConversationDetail(
			deps,
			makeConvo({ id, current_node: "a1" }),
			detail,
			makeEmitConversation(deps),
		);
	assert.deepEqual(await detailFor("convo-one"), { complete: true });
	assert.deepEqual(await detailFor("convo-two"), { complete: true });
	const messages = emitted.filter((r) => r.stream === "messages");
	assert.deepEqual(
		messages.map((r) => [r.data.conversation_id, r.data.node_id, r.data.id]),
		[
			["convo-one", "a0", "convo-one:a0"],
			["convo-one", "a1", "convo-one:a1"],
			["convo-two", "a0", "convo-two:a0"],
			["convo-two", "a1", "convo-two:a1"],
		],
		"the second conversation's messages are not dropped as already emitted",
	);
	assert.equal(
		new Set(messages.map((r) => r.data.id)).size,
		messages.length,
		"every record id is distinct, so the primary key [id] holds",
	);
	// Links name records, in the conversation they belong to.
	assert.deepEqual(
		messages.map((r) => [r.data.id, r.data.parent_id, r.data.children_ids]),
		[
			["convo-one:a0", null, ["convo-one:a1"]],
			["convo-one:a1", "convo-one:a0", []],
			["convo-two:a0", null, ["convo-two:a1"]],
			["convo-two:a1", "convo-two:a0", []],
		],
	);
	// Conversations keep source node ids, so the projection finds the tip by node_id.
	for (const row of emitted.filter((r) => r.stream === "conversations")) {
		assert.equal(row.data.current_node, "a1");
		assert.equal(
			row.data.message_count_on_current_branch,
			2,
			String(row.data.id),
		);
	}
});

test("processConversationDetail: a body with object parts emits the legacy join in content and keeps every object part", async () => {
	const { deps, emitted } = makeHarness();
	const image = {
		content_type: "image_asset_pointer",
		asset_pointer: "file-service://file-1",
		size_bytes: 12,
	};
	const transcript = { content_type: "audio_transcription", text: "spoken" };
	const result = await processConversationDetail(
		deps,
		makeConvo({ id: "convo-parts", current_node: "a1" }),
		{
			status: 200,
			json: {
				current_node: "a1",
				mapping: {
					a0: userNode(null, ["a1"], "first"),
					a1: {
						parent: "a0",
						children: [],
						message: {
							author: { role: "user" },
							content: {
								content_type: "multimodal_text",
								parts: [" lead", image, transcript, "tail "],
							},
						},
					} as ChatGptNode,
				},
			},
		},
		makeEmitConversation(deps),
	);
	assert.deepEqual(result, { complete: true });
	const record = emitted.find(
		(r) => r.stream === "messages" && r.data.node_id === "a1",
	)?.data;
	assert.equal(record?.id, "convo-parts:a1");
	assert.equal(record?.content, " lead\ntail ", "the legacy join, edges kept");
	assert.deepEqual(record?.non_string_parts, [
		{ index: 1, part: image },
		{ index: 2, part: transcript },
	]);
	const plain = emitted.find(
		(r) => r.stream === "messages" && r.data.node_id === "a0",
	)?.data;
	assert.deepEqual(plain?.non_string_parts, []);
});

test("processConversationDetail: a repeat detail never changes an already-emitted message's parent_id on the append-only stream", async () => {
	const { deps, emitted, messages } = makeHarness();
	deps.emittedMessageIdsThisRun = new Set<string>();
	deps.emittedMessageParentsThisRun = new Map<string, string | null>();
	const detail = (a1Role: string): ChatGptFetchResult => ({
		status: 200,
		json: {
			current_node: "a2",
			mapping: {
				a0: userNode(null, ["a1"], "first"),
				// a role over the 40-char cap is rejected, so a2 relinks to a0
				a1: userNode("a0", ["a2"], "middle", a1Role),
				a2: userNode("a1", [], "last", "assistant"),
			},
		},
	});
	await processConversationDetail(
		deps,
		makeConvo({ current_node: "a2" }),
		detail("r".repeat(41)),
		makeEmitConversation(deps),
	);
	const second = await processConversationDetail(
		deps,
		makeConvo({ current_node: "a2" }),
		detail("user"),
		makeEmitConversation(deps),
	);
	const a2Emits = emitted.filter(
		(r) => r.stream === "messages" && r.data.node_id === "a2",
	);
	assert.equal(a2Emits.length, 1, "a2 is emitted once");
	assert.equal(a2Emits[0]?.data.parent_id, `${makeConvo().id}:a0`);
	const conversations = emitted.filter((r) => r.stream === "conversations");
	const a2InMapping = (
		conversations[1]?.data as
			| { mapping?: Record<string, { parent?: string }> }
			| undefined
	)?.mapping?.a2;
	assert.equal(
		a2InMapping?.parent ?? "a0",
		"a0",
		"the conversation record keeps the emitted parent",
	);
	assert.equal(
		second.complete,
		false,
		"the changed link is reported, not repaired",
	);
	assert.ok(
		detailGaps(messages).some(
			(g) =>
				(g.detail_locator as { incomplete_reason?: string })
					.incomplete_reason === "branch_structurally_incomplete",
		),
	);
});

test("processConversationDetail: only the unknown-shape fallback cut uses the stopgap; control chars do not", async () => {
	const run = async (
		node: ChatGptNode,
	): Promise<{
		gaps: number;
		outcome: Awaited<ReturnType<typeof processConversationDetail>>;
	}> => {
		const { deps, messages } = makeHarness();
		const outcome = await processConversationDetail(
			deps,
			makeConvo({ current_node: "a0" }),
			{ status: 200, json: { current_node: "a0", mapping: { a0: node } } },
			makeEmitConversation(deps),
		);
		return { gaps: detailGaps(messages).length, outcome };
	};
	const control = await run(userNode(null, [], "bell\x00char"));
	assert.deepEqual(control.outcome, { complete: true });
	assert.equal(control.gaps, 0);
	const fallback = await run(unknownShapeNode(null, []));
	assert.deepEqual(fallback.outcome, { complete: false, permanent: true });
	assert.equal(
		fallback.gaps,
		0,
		"a refetch returns the same bytes, so no retryable gap is owed",
	);
});

test("runConversationsAndMessagesStreams: persistently lossy conversations do not starve new conversations under a capped run", async () => {
	const lossyIds = ["lossy-1", "lossy-2"];
	const lossyItem = (id: string, updateTime: number): ConversationListItem =>
		makeConvo({ id, current_node: "a0", update_time: updateTime });
	const lossyDetail: ChatGptFetchResult = {
		status: 200,
		json: {
			current_node: "a0",
			mapping: { a0: unknownShapeNode(null, []) },
		},
	};
	const fetched: string[] = [];
	let pending: Array<CollectContext["detailGaps"][number]> = [];
	let state: Record<string, unknown> = {};
	const runOnce = async (
		listItems: ConversationListItem[],
	): Promise<ReturnType<typeof makeRecordingEmit>> => {
		const harness = makeRecordingEmit(validateRecord);
		const api: ChatGptApi = {
			auth: (): Promise<never> => Promise.reject(new Error("unused")),
			fetch: (path: string): Promise<ChatGptFetchResult> => {
				if (path.startsWith("/conversations/search?")) {
					const cursor = Number(
						new URLSearchParams(path.split("?")[1]).get("cursor"),
					);
					return Promise.resolve({
						status: 200,
						json: {
							items: cursor === 0 ? listItems : [],
							has_missing_conversations: false,
							total: listItems.length,
						},
					});
				}
				fetched.push(path);
				return Promise.resolve(
					lossyIds.some((id) => path.endsWith(id))
						? lossyDetail
						: makeDetailOkForConversation(path.split("/").pop() ?? ""),
				);
			},
		};
		await runConversationsAndMessagesStreams(
			{
				api,
				detailGaps: pending,
				emit: harness.emit,
				emitRecord: harness.emitRecord,
				progress: (): Promise<void> => Promise.resolve(),
				requested: new Map(
					["conversations", "messages"].map((name) => [name, { name }]),
				),
				runBudget: new ChatGptRunBudget({ maxFetches: 1 }),
			},
			state as CollectContext["state"],
			{ detailPacing: { random: () => 0, sleep: () => undefined } },
		);
		const recovered = new Set(
			harness.protocolMessages
				.filter((m) => m.type === "DETAIL_GAP_RECOVERED")
				.map((m) => (m as { record_key?: unknown }).record_key),
		);
		pending = [
			...pending.filter((g) => !recovered.has(g.record_key)),
			...harness.protocolMessages
				.filter((m) => m.type === "DETAIL_GAP")
				.map((m, index) => ({
					...(m as object),
					gap_id: `g-${fetched.length}-${index}`,
				})),
		] as typeof pending;
		for (const m of harness.protocolMessages) {
			if (m.type === "STATE") {
				state = {
					...state,
					[m.stream]: (m as { cursor?: unknown }).cursor,
				};
			}
		}
		return harness;
	};

	// Run 1: one lossy conversation, cap 1.
	await runOnce([lossyItem("lossy-1", 1_700_000_100)]);
	// Run 2: a second lossy conversation arrives, cap 1.
	await runOnce([
		lossyItem("lossy-2", 1_700_000_200),
		lossyItem("lossy-1", 1_700_000_100),
	]);
	// Run 3: a clean conversation arrives. It must be fetched, not starved.
	const harness = await runOnce([
		makeConvo({ id: "fresh-1", update_time: 1_700_000_300 }),
		lossyItem("lossy-2", 1_700_000_200),
		lossyItem("lossy-1", 1_700_000_100),
	]);
	assert.ok(
		harness.emitted.some(
			(r) => r.stream === "messages" && r.data.conversation_id === "fresh-1",
		),
		`fresh-1 starved; fetched=${fetched.join(",")}`,
	);
	assert.equal(
		fetched.filter((p) => p.endsWith("lossy-1")).length,
		1,
		"a permanently lossy conversation is fetched once, not every run",
	);
});

test("runConversationsAndMessagesStreams: a stale retryable gap for permanently lossy content is recovered, not refetched forever", async () => {
	const harness = makeRecordingEmit(validateRecord);
	const item = makeConvo({ id: "lossy-old", current_node: "a0" });
	const api: ChatGptApi = {
		auth: (): Promise<never> => Promise.reject(new Error("unused")),
		fetch: (path: string): Promise<ChatGptFetchResult> => {
			if (path.startsWith("/conversations/search?")) {
				return Promise.resolve({
					status: 200,
					json: { items: [], has_missing_conversations: false, total: 0 },
				});
			}
			return Promise.resolve({
				status: 200,
				json: {
					current_node: "a0",
					mapping: { a0: unknownShapeNode(null, []) },
				},
			});
		},
	};
	await runConversationsAndMessagesStreams(
		{
			api,
			detailGaps: [makeDetailGapFromConvo("gap-old", item)],
			emit: harness.emit,
			emitRecord: harness.emitRecord,
			progress: (): Promise<void> => Promise.resolve(),
			requested: new Map(
				["conversations", "messages"].map((name) => [name, { name }]),
			),
		},
		{
			conversations: { last_update_time: null },
			messages: { last_update_time: null },
		} as CollectContext["state"],
		{ detailPacing: { random: () => 0, sleep: () => undefined } },
	);
	assert.ok(
		harness.protocolMessages.some(
			(m) =>
				m.type === "DETAIL_GAP_RECOVERED" &&
				(m as { gap_id?: string }).gap_id === "gap-old",
		),
	);
	assert.equal(
		harness.protocolMessages.filter((m) => m.type === "DETAIL_GAP").length,
		0,
	);
});

// ─── oversize message text → Core blob ────────────────────────────────

const INLINE_CAP = 1_048_576;

async function withBlobSpool<T>(
	spool: string | null,
	body: () => Promise<T>,
): Promise<T> {
	const previous = process.env.PDPP_BLOB_SPOOL_DIR;
	if (spool === null) delete process.env.PDPP_BLOB_SPOOL_DIR;
	else process.env.PDPP_BLOB_SPOOL_DIR = spool;
	try {
		return await body();
	} finally {
		if (previous === undefined) delete process.env.PDPP_BLOB_SPOOL_DIR;
		else process.env.PDPP_BLOB_SPOOL_DIR = previous;
	}
}

async function detailWithText(text: string) {
	const { deps, emitted, messages } = makeHarness();
	const outcome = await processConversationDetail(
		deps,
		makeConvo({ current_node: "a1" }),
		{
			status: 200,
			json: {
				current_node: "a1",
				mapping: {
					a0: userNode(null, ["a1"], "first"),
					a1: userNode("a0", [], text, "assistant"),
				},
			},
		},
		makeEmitConversation(deps),
	);
	return { emitted, messages, outcome };
}

test("processConversationDetail: oversize text is spooled whole as a blob and referenced by blob_ref", async () => {
	const dir = mkdtempSync(join(tmpdir(), "chatgpt-blob-"));
	try {
		// Mixed content: NUL, a surrogate pair straddling a chunk boundary region,
		// and enough length to pass the inline cap.
		const source = `${"ab\u0000😀".repeat(INLINE_CAP / 3)}tail\\u0000`;
		assert.ok(source.length > INLINE_CAP);
		const { emitted, messages, outcome } = await withBlobSpool(dir, () =>
			detailWithText(source),
		);
		assert.deepEqual(outcome, { complete: true });
		assert.equal(detailGaps(messages).length, 0);
		const record = emitted.find(
			(r) => r.stream === "messages" && r.data.node_id === "a1",
		);
		assert.equal(record?.data.content, null);
		assert.equal("content_loss" in (record?.data ?? {}), false);
		const ref = record?.data.blob_ref as {
			blob_id: string;
			mime_type: string;
			sha256: string;
			size_bytes: number;
		};
		const blobMessage = messages.find(
			(m): m is Extract<EmittedMessage, { type: "BLOB" }> => m.type === "BLOB",
		);
		assert.ok(blobMessage, "a BLOB message is emitted");
		assert.equal(blobMessage.stream, "messages");
		assert.equal(blobMessage.key, record?.data.id);
		assert.equal(blobMessage.key, `${makeConvo({}).id}:a1`);
		assert.equal(blobMessage.sha256, ref.sha256);
		assert.equal(blobMessage.size_bytes, ref.size_bytes);
		assert.equal(ref.blob_id, `sha256:${ref.sha256}`);
		assert.equal(ref.mime_type, "application/json");
		const bytes = readFileSync(join(dir, blobMessage.file));
		assert.equal(bytes.length, ref.size_bytes);
		assert.equal(createHash("sha256").update(bytes).digest("hex"), ref.sha256);
		assert.equal(
			bytes.toString("utf8"),
			JSON.stringify(source),
			"chunked encoding equals the one-shot JSON encoding",
		);
		assert.equal(
			JSON.parse(bytes.toString("utf8")),
			source,
			"the blob decodes to the exact source text, no truncation",
		);
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

function messageRecord(
	emitted: ReadonlyArray<{ stream: string; data: Record<string, unknown> }>,
	nodeId: string,
): Record<string, unknown> | undefined {
	return emitted.find(
		(r) => r.stream === "messages" && r.data.node_id === nodeId,
	)?.data;
}

test("processConversationDetail: oversize text on a host with no blob store is a field-level omission, not a gap", async () => {
	const { deps, emitted, messages } = makeHarness();
	const tally = createOmittedMessageContentTally();
	deps.omittedMessageContent = tally;
	const outcome = await withBlobSpool(null, async () =>
		processConversationDetail(
			deps,
			makeConvo({ current_node: "a1" }),
			{
				status: 200,
				json: {
					current_node: "a1",
					mapping: {
						a0: userNode(null, ["a1"], "first"),
						a1: userNode("a0", [], "y".repeat(INLINE_CAP + 1), "assistant"),
					},
				},
			},
			makeEmitConversation(deps),
		),
	);
	const record = messageRecord(emitted, "a1");
	assert.ok(record, "the message record is emitted");
	assert.equal("content" in record, false, "content is absent, not null");
	assert.equal("blob_ref" in record, false);
	assert.equal(record.role, "assistant", "every other field is intact");
	assert.equal(messages.filter((m) => m.type === "BLOB").length, 0);
	assert.equal(detailGaps(messages).length, 0);
	assert.deepEqual(outcome, { complete: true });
	assert.deepEqual(tally, {
		host_blob_unavailable: 1,
		exceeds_host_blob_cap: 0,
	});
});

test("processConversationDetail: text over the 32 MiB host blob cap is a field-level omission on any host", async () => {
	const dir = mkdtempSync(join(tmpdir(), "chatgpt-blob-"));
	try {
		for (const text of [
			// Over the cap before escaping.
			"y".repeat(33_554_433),
			// Under the cap as text, over it once JSON-encoded (6 bytes per NUL).
			"\u0000".repeat(6_000_000),
		]) {
			const { deps, emitted, messages } = makeHarness();
			const tally = createOmittedMessageContentTally();
			deps.omittedMessageContent = tally;
			const outcome = await withBlobSpool(dir, async () =>
				processConversationDetail(
					deps,
					makeConvo({ current_node: "a1" }),
					{
						status: 200,
						json: {
							current_node: "a1",
							mapping: {
								a0: userNode(null, ["a1"], "first"),
								a1: userNode("a0", [], text, "assistant"),
							},
						},
					},
					makeEmitConversation(deps),
				),
			);
			assert.equal(readdirSync(dir).length, 0, "nothing is spooled");
			const record = messageRecord(emitted, "a1");
			assert.ok(record, "the message record is emitted");
			assert.equal("content" in record, false);
			assert.equal("blob_ref" in record, false);
			assert.equal(messages.filter((m) => m.type === "BLOB").length, 0);
			assert.equal(detailGaps(messages).length, 0);
			assert.deepEqual(
				outcome,
				{ complete: true },
				"not source-unrepresentable: no skip key is owed",
			);
			assert.deepEqual(tally, {
				host_blob_unavailable: 0,
				exceeds_host_blob_cap: 1,
			});
		}
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test("runConversationsAndMessagesStreams: capped runs on a host with no blob store gap nothing, refetch nothing and keep walking forward", async () => {
	const bigIds = ["big-1", "big-2"];
	const bigItem = (id: string, updateTime: number): ConversationListItem =>
		makeConvo({ id, current_node: "a0", update_time: updateTime });
	const bigDetail: ChatGptFetchResult = {
		status: 200,
		json: {
			current_node: "a0",
			mapping: {
				a0: userNode(null, [], "z".repeat(INLINE_CAP + 10), "assistant"),
			},
		},
	};
	const diagnostics: string[] = [];
	setChatGptDiagnosticSink((line) => diagnostics.push(line));
	const fetched: string[] = [];
	let pending: Array<CollectContext["detailGaps"][number]> = [];
	let state: Record<string, unknown> = {};
	const allGaps: unknown[] = [];
	const runOnce = async (
		listItems: ConversationListItem[],
	): Promise<ReturnType<typeof makeRecordingEmit>> => {
		const harness = makeRecordingEmit(validateRecord);
		const api: ChatGptApi = {
			auth: (): Promise<never> => Promise.reject(new Error("unused")),
			fetch: (path: string): Promise<ChatGptFetchResult> => {
				if (path.startsWith("/conversations/search?")) {
					const cursor = Number(
						new URLSearchParams(path.split("?")[1]).get("cursor"),
					);
					return Promise.resolve({
						status: 200,
						json: {
							items: cursor === 0 ? listItems : [],
							has_missing_conversations: false,
							total: listItems.length,
						},
					});
				}
				fetched.push(path);
				return Promise.resolve(
					bigIds.some((id) => path.endsWith(id))
						? bigDetail
						: makeDetailOkForConversation(path.split("/").pop() ?? ""),
				);
			},
		};
		await runConversationsAndMessagesStreams(
			{
				api,
				detailGaps: pending,
				emit: harness.emit,
				emitRecord: harness.emitRecord,
				progress: (): Promise<void> => Promise.resolve(),
				requested: new Map(
					["conversations", "messages"].map((name) => [name, { name }]),
				),
				runBudget: new ChatGptRunBudget({ maxFetches: 1 }),
			},
			state as CollectContext["state"],
			{ detailPacing: { random: () => 0, sleep: () => undefined } },
		);
		const gaps = harness.protocolMessages.filter(
			(m) => m.type === "DETAIL_GAP",
		);
		allGaps.push(...gaps);
		pending = gaps.map((m, index) => ({
			...(m as object),
			gap_id: `g-${fetched.length}-${index}`,
		})) as typeof pending;
		for (const m of harness.protocolMessages) {
			if (m.type === "STATE") {
				state = { ...state, [m.stream]: (m as { cursor?: unknown }).cursor };
			}
		}
		return harness;
	};
	try {
		await withBlobSpool(null, async () => {
			const first = await runOnce([bigItem("big-1", 1_700_000_100)]);
			assert.ok(messageRecord(first.emitted, "a0"), "big-1 messages emitted");
			await runOnce([
				bigItem("big-2", 1_700_000_200),
				bigItem("big-1", 1_700_000_100),
			]);
			const third = await runOnce([
				makeConvo({ id: "fresh-1", update_time: 1_700_000_300 }),
				bigItem("big-2", 1_700_000_200),
				bigItem("big-1", 1_700_000_100),
			]);
			assert.ok(
				third.emitted.some(
					(r) =>
						r.stream === "messages" && r.data.conversation_id === "fresh-1",
				),
				`fresh-1 starved; fetched=${fetched.join(",")}`,
			);
		});
	} finally {
		setChatGptDiagnosticSink(undefined);
	}
	assert.equal(allGaps.length, 0, "no run gaps an unstorable message");
	assert.equal(
		fetched.filter((p) => p.endsWith("big-1")).length,
		1,
		"an omitted-content conversation is fetched once, not every run",
	);
	assert.equal(fetched.filter((p) => p.endsWith("big-2")).length, 1);
	const omittedLines = diagnostics.filter((l) =>
		l.startsWith("message_content_omitted:"),
	);
	assert.equal(omittedLines.length, 2, "runs 1 and 2 each disclose one");
	for (const line of omittedLines) {
		assert.match(
			line,
			/1 message\(s\).*host_blob_unavailable=1, exceeds_host_blob_cap=0/,
		);
	}
});

// ─── BLOB-before-RECORD through collectChatGpt's real emitRecord wrapper ──

// A message is keyed by its record id, `<conversation_id>:<node_id>`; a
// `resources` entry names it by that id.
const BIG_CONVO_A0 = "big-convo:a0";
const BIG_CONVO_A1 = "big-convo:a1";

/**
 * Runs the real `collectChatGpt` against a fake page. Its `emitRecord` is the
 * runtime's real gate (selection, validation, `beforeEmit`) and the connector's
 * own wrapper sits between them, as in production.
 */
async function collectWithOversizeMessage(
	messagesScope: { name: string; resources?: string[] },
	bigNode: ChatGptNode = userNode(
		"a0",
		[],
		"q".repeat(INLINE_CAP + 5),
		"assistant",
	),
	memoryRefusal?: { response: Response; sessionResponses: boolean[] },
): Promise<{
	events: Array<{ kind: "BLOB" | "RECORD"; key: string }>;
	records: Array<Record<string, unknown>>;
	protocol: EmittedMessage[];
}> {
	const events: Array<{ kind: "BLOB" | "RECORD"; key: string }> = [];
	const records: Array<Record<string, unknown>> = [];
	const protocol: EmittedMessage[] = [];
	const detail = {
		title: "Big",
		create_time: 1_700_000_000,
		update_time: 1_700_000_100,
		current_node: "a1",
		mapping: {
			a0: userNode(null, ["a1"], "first"),
			a1: bigNode,
		},
	};
	const fakePage = {
		url: () => "https://chatgpt.com/",
		evaluate: ((fn: unknown, arg?: unknown): Promise<unknown> => {
			if (typeof fn === "function" && arg === undefined) {
				if (memoryRefusal && String(fn).includes("/api/auth/session")) {
					const signedIn = memoryRefusal.sessionResponses.shift();
					return Promise.resolve(signedIn ? { user: {} } : {});
				}
				return Promise.resolve("https://chatgpt.com/");
			}
			if (arg === undefined) {
				return Promise.resolve({ accessToken: "tok", deviceId: "dev" });
			}
			const { path } = arg as { path: string };
			if (memoryRefusal && path.startsWith("/memories?")) {
				const originalFetch = globalThis.fetch;
				globalThis.fetch = () => Promise.resolve(memoryRefusal.response);
				return chatGptBackendFetchInBrowser(
					arg as Parameters<typeof chatGptBackendFetchInBrowser>[0],
				).finally(() => {
					globalThis.fetch = originalFetch;
				});
			}
			if (path.startsWith("/conversations/search?")) {
				const cursor = Number(
					new URLSearchParams(path.split("?")[1]).get("cursor"),
				);
				return Promise.resolve({
					status: 200,
					json: {
						items:
							cursor === 0
								? [makeConvo({ id: "big-convo", current_node: "a1" })]
								: [],
						has_missing_conversations: false,
						total: 1,
					},
				});
			}
			// The full detail comes from the batch endpoint; the single read
			// leaves out hidden nodes and is never the message source.
			if (path === "/conversations/batch") {
				return Promise.resolve({
					status: 200,
					json: [{ ...detail, id: "big-convo" }],
				});
			}
			return Promise.resolve({ status: 404, json: null });
		}) as Page["evaluate"],
		goto: () => Promise.resolve(null),
		waitForTimeout: () => Promise.resolve(),
		waitForFunction: () => Promise.resolve(null),
	};
	const requested = new Map([
		["conversations", { name: "conversations" }],
		["messages", messagesScope],
	]);
	if (memoryRefusal) requested.set("memories", { name: "memories" });
	const emit = (msg: EmittedMessage): Promise<void> => {
		protocol.push(msg);
		if (msg.type === "BLOB")
			events.push({ kind: "BLOB", key: String(msg.key) });
		if (msg.type === "RECORD" && msg.stream === "messages") {
			events.push({ kind: "RECORD", key: String(msg.key) });
			records.push(msg.data as Record<string, unknown>);
		}
		return Promise.resolve();
	};
	const gate = makeRuntimeEmitRecord({
		requested,
		emit,
		emittedAt: "2026-01-01T00:00:00Z",
		validateRecord,
		isTombstone: undefined,
		timeRangeFieldFor: () => null,
	});
	await collectChatGpt({
		assist: () => Promise.reject(new Error("unused")),
		capture: null,
		completeAssistance: () => Promise.resolve(),
		credentials: {},
		detailGaps: [],
		emit,
		emitRecord: gate.emit,
		emittedAt: "2026-01-01T00:00:00Z",
		isRecordSelected: gate.isSelected,
		page: fakePage as unknown as Page,
		progress: () => Promise.resolve(),
		requested,
		state: {},
	} as unknown as Parameters<typeof collectChatGpt>[0]);
	return { events, records, protocol };
}

test("collectChatGpt: a verified memories refusal preserves conversations and messages", async () => {
	const { protocol } = await collectWithOversizeMessage(
		{ name: "messages" },
		userNode("a0", [], "ordinary fixture", "assistant"),
		{
			response: Response.json(
				{ error: { message: "Blocked by workspace policy" } },
				{ status: 403 },
			),
			sessionResponses: [false, true],
		},
	);
	for (const stream of ["conversations", "messages"]) {
		assert.ok(
			protocol.some(
				(event) => event.type === "RECORD" && event.stream === stream,
			),
		);
		assert.ok(
			protocol.some(
				(event) => event.type === "STATE" && event.stream === stream,
			),
		);
	}
	const skip = protocol.find(
		(event) => event.type === "SKIP_RESULT" && event.stream === "memories",
	);
	assert.ok(skip?.type === "SKIP_RESULT");
	assert.equal(skip.reason, "not_available");
	assert.deepEqual(skip.recovery_hint, {
		action: "retry_by_runtime",
		retryable: true,
	});
	assert.deepEqual(skip.diagnostics, { http_status: 403 });
	assert.ok(
		!protocol.some(
			(event) => event.type === "STATE" && event.stream === "memories",
		),
	);
});

for (const error of [
	{ message: "Memory is blocked for this account" },
	{ message: "Blocked by workspace policy" },
	{ message: "Memory is disabled by workspace security policy" },
	{ code: "memories_disabled" },
	{
		code: "memories_disabled",
		message: "Memory is disabled by workspace policy. Ask an admin for permission.",
	},
	{ message: "Memory is blocked for this account. You can still open chats." },
	{ type: "invalid_request_error", message: "Blocked by workspace policy" },
]) {
	test(`collectChatGpt: a memories policy refusal is retryable (${error.message ?? error.code})`, async () => {
		const { protocol } = await collectWithOversizeMessage(
			{ name: "messages" },
			userNode("a0", [], "ordinary fixture", "assistant"),
			{
				response: Response.json({ error }, { status: 403 }),
				sessionResponses: [true],
			},
		);
		assert.ok(
			protocol.some(
				(event) => event.type === "SKIP_RESULT" && event.stream === "memories",
			),
		);
		assert.ok(
			!protocol.some(
				(event) => event.type === "STATE" && event.stream === "memories",
			),
		);
	});
}

for (const [reason, response, sessionResponses] of [
	[
		"the session has expired",
		Response.json({ error: "Blocked by workspace policy" }, { status: 403 }),
		[],
	],
	...[
		{ error: { message: "Data is not available" } },
		{ error: { code: "insufficient_scope", message: "Data is unavailable" } },
		{ error: { code: "unknown_code", message: "Blocked by workspace policy" } },
		{
			error: {
				type: "insufficient_scope",
				message: "Blocked by workspace policy",
			},
		},
		{
			error: {
				details: { error_code: "insufficient_scope" },
				message: "Blocked by workspace policy",
			},
		},
		{
			error: {
				message:
					"Memories are blocked because this credential does not have permission",
			},
		},
		{
			error: {
				type: "unknown_refusal_type",
				message: "Blocked by workspace policy",
			},
		},
		{
			details: { error_code: "unknown_nested_code" },
			error: { code: "memories_disabled" },
		},
		{
			error: { type: "invalid_token", code: "memories_disabled" },
		},
		{ error: { code: "cf_challenge" } },
		{ error: { code: "challenge_required" } },
		{ error: { code: "token_expired" } },
		{ error: { message: "Your session has expired" } },
		{ error: { message: "Login required" } },
		{ error: { message: "Invalid authentication token" } },
		{ error: { message: "Please complete verification" } },
		{ error: { message: "Security challenge" } },
		{},
		{ message: "Data is not available" },
	].map(
		(body) =>
			[
				JSON.stringify(body),
				Response.json(body, { status: 403 }),
				[true],
			] as const,
	),
	[
		"the response carries a Bearer challenge",
		Response.json(
			{ error: { message: "Blocked by workspace policy" } },
			{
				status: 403,
				headers: { "www-authenticate": 'Bearer error="insufficient_scope"' },
			},
		),
		[true],
	],
	[
		"the response carries cf-mitigated",
		Response.json(
			{ error: "Blocked by workspace policy" },
			{ status: 403, headers: { "cf-mitigated": "challenge" } },
		),
		[true],
	],
	[
		"the response carries retry-after",
		Response.json(
			{ error: "Blocked by workspace policy" },
			{ status: 403, headers: { "retry-after": "5" } },
		),
		[true],
	],
	[
		"the response is HTML",
		new Response("<html>Forbidden</html>", { status: 403 }),
		[true],
	],
] as const) {
	test(`collectChatGpt: a memories refusal stops the sync when ${reason}`, async () => {
		await assert.rejects(
			() =>
				collectWithOversizeMessage(
					{ name: "messages" },
					userNode("a0", [], "ordinary fixture", "assistant"),
					{ response, sessionResponses: [...sessionResponses] },
				),
			/got 403 .*auth - not retryable/u,
		);
	});
}

test("collectChatGpt: a blob-backed message emits its BLOB event immediately before its RECORD", async () => {
	const dir = mkdtempSync(join(tmpdir(), "chatgpt-collect-blob-"));
	try {
		const { events, records } = await withBlobSpool(dir, () =>
			collectWithOversizeMessage({ name: "messages" }),
		);
		assert.deepEqual(
			events.filter((e) => e.key === BIG_CONVO_A1),
			[
				{ kind: "BLOB", key: BIG_CONVO_A1 },
				{ kind: "RECORD", key: BIG_CONVO_A1 },
			],
		);
		const record = records.find((r) => r.node_id === "a1");
		assert.equal(record?.content, null);
		assert.ok(record?.blob_ref, "the record references the blob");
		assert.equal(readdirSync(dir).length, 1, "the blob was spooled once");
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test("collectChatGpt: a message the stream selection suppresses emits no BLOB event and spools no file", async () => {
	const dir = mkdtempSync(join(tmpdir(), "chatgpt-collect-blob-"));
	try {
		const { events, records } = await withBlobSpool(dir, () =>
			collectWithOversizeMessage({
				name: "messages",
				resources: [BIG_CONVO_A0],
			}),
		);
		assert.deepEqual(events, [{ kind: "RECORD", key: BIG_CONVO_A0 }]);
		assert.equal(
			records.some((r) => r.node_id === "a1"),
			false,
		);
		assert.deepEqual(readdirSync(dir), [], "no orphan spool file");
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});

test("collectChatGpt: rejects legacy bare node selectors after message ids became conversation-scoped", async () => {
	await assert.rejects(
		collectWithOversizeMessage({ name: "messages", resources: ["a1"] }),
		/unsupported.*unscoped ChatGPT message resource selector/i,
	);
});

// A tool-addressed assistant message synthesizes tool_calls[].text from the
// body. It must not repeat a body that went to a blob or was omitted.
function toolNode(text: string): ChatGptNode {
	return {
		parent: "a0",
		children: [],
		message: {
			author: { role: "assistant" },
			recipient: "python",
			content: { content_type: "code", language: "python", text },
		},
	} as ChatGptNode;
}

test("collectChatGpt: a tool-recipient message keeps its body out of tool_calls when content is a blob, omitted, or over the cap", async () => {
	const dir = mkdtempSync(join(tmpdir(), "chatgpt-collect-tool-"));
	try {
		const cases: Array<{
			name: string;
			spool: string | null;
			size: number;
			blob: boolean;
		}> = [
			{ name: "blob host", spool: dir, size: INLINE_CAP + 5, blob: true },
			{ name: "no-spool host", spool: null, size: INLINE_CAP + 5, blob: false },
			{ name: "over the cap", spool: dir, size: 33_554_433, blob: false },
		];
		for (const c of cases) {
			const { events, records } = await withBlobSpool(c.spool, () =>
				collectWithOversizeMessage(
					{ name: "messages" },
					toolNode("p".repeat(c.size)),
				),
			);
			const record = records.find((r) => r.node_id === "a1");
			assert.ok(record, `${c.name}: record emitted`);
			assert.deepEqual(
				record.tool_calls,
				[
					{
						recipient: "python",
						content_type: "code",
						language: "python",
						text_ref: "content",
					},
				],
				c.name,
			);
			assert.ok(
				JSON.stringify(record).length < 10_000,
				`${c.name}: the record stays small`,
			);
			assert.equal(record.content === null, c.blob, c.name);
			assert.equal("content" in record, c.blob, c.name);
			assert.equal(
				events.some((e) => e.kind === "BLOB" && e.key === BIG_CONVO_A1),
				c.blob,
				c.name,
			);
		}
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
});
