// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * ChatGPT automated session management.
 *
 * ChatGPT auth expires after ~30 days. When expired, the user must either
 * sign in via Google SSO (couldn't be fully automated without Google creds)
 * or email+password.
 *
 * Credential fields: CHATGPT_USERNAME / CHATGPT_PASSWORD, resolved for THIS
 * connection from the runtime-supplied `credentials` (never read from
 * process.env — see `login-credentials.ts`). ChatGPT has Cloudflare protection
 * and may demand 2FA (app approval or code entry).
 *
 * If auto-login needs owner help (Cloudflare challenge, unexpected UI, slow
 * post-submit login), emit non-blocking assistance and poll ChatGPT session
 * readiness so the run resumes as soon as login completes.
 */

import type { BrowserContext, Locator, Page } from "playwright";
import { type ManualActionReason, manualAction } from "../browser-handoff.ts";
import type {
	AssistanceCompletionStatus,
	AssistanceRequest,
	InteractionRequest,
	InteractionResponse,
	SessionCheckpointFn,
} from "../connector-runtime.ts";
import type { CaptureSession } from "../fixture-capture.ts";
import { withObservationBasis } from "../observation.ts";
import { detectCloudflareChallenge } from "../platform-probes.ts";
import { waitForElementExpectation } from "./locator-helpers.ts";
import {
	type LoginCredentialFields,
	resolveLoginCredentials,
} from "./login-credentials.ts";
import { hideTypedValues } from "./typed-values.ts";

/**
 * Where ChatGPT's sign-in pair lives in the runtime-resolved `credentials`
 * object. Must match the manifest's `credential_capture` env mapping (see
 * `src/generated/static-secret-registry.generated.ts`).
 */
const CHATGPT_LOGIN_FIELDS: LoginCredentialFields = {
	password: ["CHATGPT_PASSWORD"],
	username: ["CHATGPT_USERNAME"],
};

interface EnsureChatGptSessionArgs {
	allowInteractiveAuthRepair?: boolean;
	assist?: (req: AssistanceRequest) => Promise<string>;
	capture?: CaptureSession | null;
	/**
	 * Session-establishment progress hook. The runtime resets the
	 * no-progress watchdog deadline on each call. The push-approval poll calls
	 * it on every iteration so a long (but progressing) wait on an external app
	 * approval is not failed closed by the watchdog. Optional so call sites that
	 * do not wire it (older callers, tests) still work — when absent the poll
	 * simply does not advance the watchdog, matching pre-change behavior.
	 */
	checkpoint?: SessionCheckpointFn;
	completeAssistance?: (
		assistanceRequestId: string,
		status: AssistanceCompletionStatus,
		extra?: { message?: string },
	) => Promise<void>;
	context: BrowserContext;
	/**
	 * This connection's resolved sign-in pair, threaded from the runtime (see
	 * `login-credentials.ts`). Optional so a direct, non-runtime caller can omit
	 * it; an absent pair reports itself as absent rather than blaming the page.
	 */
	credentials?: Readonly<Record<string, string | undefined>> | undefined;
	onCredentialSubmit?: () => void;
	page: Page;
	progress?: (message: string, extra?: { stream?: string }) => Promise<void>;
	sendInteraction: (req: InteractionRequest) => Promise<InteractionResponse>;
}

interface SessionResponse {
	/** The request got no answer, or ChatGPT's server failed. */
	unreachable?: true;
	user?: unknown;
}

/** `unreachable` says nothing about the sign-in: the question had no answer. */
type SessionAnswer = "active" | "inactive" | "unreachable";

type ChatGptRouteClass =
	| "about_blank"
	| "auth"
	| "conversation"
	| "home"
	| "other"
	| "unknown"
	| "unparseable";

interface ChatGptDomSessionProbe {
	dom_logged_in: boolean;
	has_login_or_signup: boolean;
	has_sidebar: boolean;
	has_user_menu: boolean;
}

interface ChatGptAuthProbeDiagnostic extends ChatGptDomSessionProbe {
	api_session_user: boolean;
	/** How many `/api/auth/session` attempts it took before giving up (or succeeding). Honest evidence that a `false` decision survived retry, not a single transient blip. */
	api_session_user_attempts: number;
	decision:
		| "accepted_by_api_session"
		| "credential_login_required"
		| "unreachable";
	object: "chatgpt_auth_probe";
	route_class: ChatGptRouteClass;
	stage: "initial";
}

const APPROVE_SIGN_IN_TEXT = /approve sign-in/i;
const CHATGPT_DEVICE_TEXT = /chatgpt app|your devices/i;
const RESEND_PROMPT_TEXT = /resend prompt/i;
const SENT_NOTIFICATION_TEXT = /sent a notification/i;
const TRY_WITH_EMAIL_TEXT = /try with email/i;
const STORED_CREDENTIAL_REJECTION_TEXT =
	/incorrect email address or password|incorrect password|invalid password|wrong password|email or password is incorrect/i;
// One plain sentence each, for the person. What the connector saw is technical
// detail for the run log (`connectorDiagnostic`), never part of these words.
export const CHATGPT_PUSH_APPROVAL_ASSISTANCE_MESSAGE =
	"Approve the sign-in request in the ChatGPT app.";
export const CHATGPT_PUSH_APPROVAL_PROGRESS_MESSAGE =
	CHATGPT_PUSH_APPROVAL_ASSISTANCE_MESSAGE;
export const CHATGPT_PUSH_APPROVAL_FALLBACK_MESSAGE =
	"Open the ChatGPT app to approve the sign-in request.";
export const CHATGPT_BROWSER_LOGIN_ASSISTANCE_MESSAGE =
	"Sign in to ChatGPT in the secure browser to continue.";
export const CHATGPT_BROWSER_LOGIN_FALLBACK_MESSAGE =
	CHATGPT_BROWSER_LOGIN_ASSISTANCE_MESSAGE;
export const CHATGPT_SESSION_REQUIRED_NON_INTERACTIVE_MESSAGE =
	"chatgpt_session_required: ChatGPT session is not active; start an owner-attended manual refresh to repair authentication.";
/** "fetch failed" makes the runtime try the sync again by itself. */
export const CHATGPT_UNREACHABLE_MESSAGE =
	"chatgpt_unreachable: fetch failed before ChatGPT said whether the session is active.";
export const CHATGPT_STORED_CREDENTIAL_REJECTED_MESSAGE =
	"chatgpt_stored_credential_rejected: ChatGPT rejected the stored username/password credential.";
/** Declared step and expectation ids for the sign-in form (Section 3.8). */
export const CHATGPT_SIGN_IN_STEP = "sign_in";
export const CHATGPT_EMAIL_INPUT_EXPECTATION = "email_input";
const CHATGPT_EMAIL_INPUT_WAIT_MS = 10_000;
const PUSH_APPROVAL_POLL_INTERVAL_MS = 5000;
const BROWSER_LOGIN_POLL_INTERVAL_MS = 5000;
/**
 * Bounded retry for the INITIAL `/api/auth/session` probe in
 * `navigateAndProbeSession`. Root cause (chatgpt-assistance-false-positive,
 * 2026-08-18): production evidence showed a run with a cookie DB proving a
 * valid, unexpired `__Secure-next-auth.session-token` (good for months)
 * still got `api_session_user: false` on a single unretried probe fired
 * exactly 3s after `page.goto` — a transient Cloudflare re-check or
 * cookie-sync race on that one fetch, not a genuinely dead session. Because
 * `checkSession` gave the same `false` for every failure (network error, non-2xx,
 * challenge-page HTML instead of JSON), that one blip
 * fell through to the full credential-login path, which immediately hit the
 * "ChatGPT sent an app approval notification" assistance prompt on an
 * account that never needed to re-authenticate — and when the push-approval
 * poll timed out (15 min), the whole run failed for something a few extra
 * seconds of retry would have avoided entirely. A single owner-attended
 * account re-auth is expensive (a live login); a handful of cheap in-process
 * retries on an already-open page is not.
 */
const SESSION_PROBE_RETRY_ATTEMPTS = 4;
const SESSION_PROBE_RETRY_DELAY_MS = 1500;
/**
 * Default push-approval observation budget. Raised from the original 180s
 * (36 × 5s) to 900s so realistic human app-approval latency auto-resumes via
 * the non-blocking poll instead of falling through to the blocking owner-click
 * fallback. Override with `PDPP_CHATGPT_PUSH_APPROVAL_TIMEOUT_MS`.
 *
 * The poll checkpoints on every iteration (see `handlePushApproval`), so the
 * session-establishment watchdog is not tripped by a long-but-progressing wait
 * even though this budget exceeds the watchdog's default 120s no-progress
 * deadline.
 */
const PUSH_APPROVAL_DEFAULT_TIMEOUT_MS = 900_000;
const PUSH_APPROVAL_TIMEOUT_ENV = "PDPP_CHATGPT_PUSH_APPROVAL_TIMEOUT_MS";
const BROWSER_LOGIN_DEFAULT_TIMEOUT_MS = 1_800_000;
const BROWSER_LOGIN_TIMEOUT_ENV = "PDPP_CHATGPT_BROWSER_LOGIN_TIMEOUT_MS";
const CHATGPT_HOME_URL = "https://chatgpt.com/";

/**
 * Resolve the push-approval observation budget in ms. Honors a positive-integer
 * `PDPP_CHATGPT_PUSH_APPROVAL_TIMEOUT_MS`; otherwise the raised default.
 */
export function resolveChatGptPushApprovalTimeoutMs(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const raw = env[PUSH_APPROVAL_TIMEOUT_ENV]?.trim();
	if (!raw) {
		return PUSH_APPROVAL_DEFAULT_TIMEOUT_MS;
	}
	const parsed = Number.parseInt(raw, 10);
	if (!(Number.isFinite(parsed) && parsed > 0)) {
		return PUSH_APPROVAL_DEFAULT_TIMEOUT_MS;
	}
	return parsed;
}

/** Number of poll iterations for the resolved budget (at least one). */
function pushApprovalPollAttempts(
	env: NodeJS.ProcessEnv = process.env,
): number {
	return Math.max(
		1,
		Math.ceil(
			resolveChatGptPushApprovalTimeoutMs(env) / PUSH_APPROVAL_POLL_INTERVAL_MS,
		),
	);
}

export function resolveChatGptBrowserLoginTimeoutMs(
	env: NodeJS.ProcessEnv = process.env,
): number {
	const raw = env[BROWSER_LOGIN_TIMEOUT_ENV]?.trim();
	if (!raw) {
		return BROWSER_LOGIN_DEFAULT_TIMEOUT_MS;
	}
	const parsed = Number.parseInt(raw, 10);
	if (!(Number.isFinite(parsed) && parsed > 0)) {
		return BROWSER_LOGIN_DEFAULT_TIMEOUT_MS;
	}
	return parsed;
}

function browserLoginPollAttempts(
	env: NodeJS.ProcessEnv = process.env,
): number {
	return Math.max(
		1,
		Math.ceil(
			resolveChatGptBrowserLoginTimeoutMs(env) / BROWSER_LOGIN_POLL_INTERVAL_MS,
		),
	);
}

export function chatGptPushApprovalAssistance(
	env: NodeJS.ProcessEnv = process.env,
): AssistanceRequest {
	return {
		message: CHATGPT_PUSH_APPROVAL_ASSISTANCE_MESSAGE,
		progress_posture: "running",
		owner_action: "act_elsewhere",
		response_contract: "none",
		sensitivity: "non_secret",
		timeout_seconds: Math.ceil(resolveChatGptPushApprovalTimeoutMs(env) / 1000),
	};
}

export function chatGptBrowserLoginAssistance(
	env: NodeJS.ProcessEnv = process.env,
): AssistanceRequest {
	return {
		attachments: [{ kind: "browser_surface", role: "streaming_companion" }],
		message: CHATGPT_BROWSER_LOGIN_ASSISTANCE_MESSAGE,
		owner_action: "operate_attachment",
		progress_posture: "blocked",
		response_contract: "none",
		sensitivity: "non_secret",
		timeout_seconds: Math.ceil(resolveChatGptBrowserLoginTimeoutMs(env) / 1000),
	};
}

export function interactionResponseCode(
	resp: InteractionResponse,
): string | null {
	return resp.data?.code ?? resp.value ?? null;
}

function chatGptAuthProbeDiagnosticMessage(
	diagnostic: ChatGptAuthProbeDiagnostic,
): string {
	return `ChatGPT auth probe diagnostic ${JSON.stringify(diagnostic)}`;
}

/**
 * Technical detail for the run log. `progress` text is shown to the owner
 * verbatim, so diagnostics go to stderr (tests replace the sink).
 */
type ChatGptAuthDiagnosticSink = (line: string) => void;

const defaultChatGptAuthDiagnosticSink: ChatGptAuthDiagnosticSink = (line) => {
	// `console.error`, not `process.stderr`: the PageShim host passes a bare
	// `process` with no stderr, so a stderr write would throw there.
	console.error(`[chatgpt-diagnostic] ${line}`);
};

let chatGptAuthDiagnosticSink: ChatGptAuthDiagnosticSink =
	defaultChatGptAuthDiagnosticSink;

export function setChatGptAuthDiagnosticSink(
	sink: ChatGptAuthDiagnosticSink | undefined,
): void {
	chatGptAuthDiagnosticSink = sink ?? defaultChatGptAuthDiagnosticSink;
}

function checkpointOption(checkpoint: SessionCheckpointFn | undefined): {
	checkpoint?: SessionCheckpointFn;
} {
	return checkpoint ? { checkpoint } : {};
}

type SessionAssistanceHooks = Pick<
	EnsureChatGptSessionArgs,
	"assist" | "capture" | "checkpoint" | "completeAssistance" | "progress"
>;

interface SessionAssistanceHookInput {
	readonly assist: EnsureChatGptSessionArgs["assist"];
	readonly capture: EnsureChatGptSessionArgs["capture"];
	readonly checkpoint: EnsureChatGptSessionArgs["checkpoint"];
	readonly completeAssistance: EnsureChatGptSessionArgs["completeAssistance"];
	readonly progress: EnsureChatGptSessionArgs["progress"];
}

function sessionAssistanceHooks(
	hooks: SessionAssistanceHookInput,
): SessionAssistanceHooks {
	const result: SessionAssistanceHooks = {};
	if (hooks.assist) {
		result.assist = hooks.assist;
	}
	if (hooks.capture) {
		result.capture = hooks.capture;
	}
	if (hooks.checkpoint) {
		result.checkpoint = hooks.checkpoint;
	}
	if (hooks.completeAssistance) {
		result.completeAssistance = hooks.completeAssistance;
	}
	if (hooks.progress) {
		result.progress = hooks.progress;
	}
	return result;
}

export function chatGptAllowsInteractiveAuthRepair(
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const triggerKind = env.PDPP_RUN_TRIGGER_KIND?.trim();
	if (!triggerKind) {
		return true;
	}
	return triggerKind === "manual";
}

/**
 * A challenge page (whatever its status) or another refusal counts as inactive,
 * because only a person can go on from there. A question that the page could not
 * put, or whose answer was cut off, counts as unreachable: ChatGPT said nothing.
 */
async function askSession(page: Page): Promise<SessionAnswer> {
	try {
		const r = await page.evaluate(async (): Promise<SessionResponse | null> => {
			let res: Response;
			try {
				res = await fetch("/api/auth/session", { credentials: "include" });
			} catch {
				return { unreachable: true };
			}
			if (res.headers.get("cf-mitigated") === "challenge") {
				return null;
			}
			if (res.status === 429 || res.status >= 500) {
				return { unreachable: true };
			}
			if (!res.ok) {
				return null;
			}
			let body: string;
			try {
				body = await res.text();
			} catch {
				return { unreachable: true };
			}
			try {
				return JSON.parse(body) as SessionResponse;
			} catch {
				return null;
			}
		});
		if (r?.user) {
			return "active";
		}
		return r?.unreachable === true ? "unreachable" : "inactive";
	} catch {
		return "unreachable";
	}
}

async function checkSession(page: Page): Promise<boolean> {
	return (await askSession(page)) === "active";
}

/**
 * Retry the `/api/auth/session` probe a bounded number of times before
 * concluding the session is genuinely inactive. See
 * `SESSION_PROBE_RETRY_ATTEMPTS` for why: a single unretried call cannot
 * distinguish "the cookie is dead" from "this one request got a transient
 * hiccup." Returns as soon as any attempt succeeds. `unreachable` is set when
 * no attempt got an answer, so nothing is known about the session;
 * `attempts` in the result is how many calls it actually took, so the
 * diagnostic honestly shows whether a `false` verdict survived retry.
 *
 * Waits via `page.waitForTimeout` (not a bare `setTimeout`) — same wait
 * primitive every other poll in this module uses, so tests can drive it
 * through the existing `page.waitForTimeout` mock instead of real wall-clock
 * delay.
 */
export async function checkSessionWithRetry(
	page: Page,
	attempts = SESSION_PROBE_RETRY_ATTEMPTS,
): Promise<{ active: boolean; attempts: number; unreachable: boolean }> {
	let unreachable = true;
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		const answer = await askSession(page);
		if (answer === "active") {
			return { active: true, attempts: attempt, unreachable: false };
		}
		unreachable &&= answer === "unreachable";
		if (attempt < attempts) {
			await page.waitForTimeout(SESSION_PROBE_RETRY_DELAY_MS);
		}
	}
	return { active: false, attempts, unreachable };
}

async function checkLoggedInViaDOMDetails(
	page: Page,
): Promise<ChatGptDomSessionProbe> {
	try {
		const result = await page.evaluate((): ChatGptDomSessionProbe => {
			const allButtons = document.querySelectorAll("button, a");
			const hasLoginButton = Array.from(allButtons).some((el): boolean => {
				const text = el.textContent?.toLowerCase() ?? "";
				return text.includes("log in") || text.includes("sign up");
			});
			const hasSidebar =
				!!document.querySelector('nav[aria-label="Chat history"]') ||
				!!document.querySelector('nav a[href^="/c/"]') ||
				document.querySelectorAll("nav").length > 0;
			const hasUserMenu =
				!!document.querySelector('[data-testid="profile-button"]') ||
				!!document.querySelector('button[aria-label*="User menu"]');
			return {
				dom_logged_in: !hasLoginButton && (hasSidebar || hasUserMenu),
				has_login_or_signup: hasLoginButton,
				has_sidebar: hasSidebar,
				has_user_menu: hasUserMenu,
			};
		});
		if (result && typeof result === "object") {
			return {
				dom_logged_in: result.dom_logged_in === true,
				has_login_or_signup: result.has_login_or_signup === true,
				has_sidebar: result.has_sidebar === true,
				has_user_menu: result.has_user_menu === true,
			};
		}
		if (typeof result === "boolean") {
			return {
				dom_logged_in: result,
				has_login_or_signup: false,
				has_sidebar: result,
				has_user_menu: false,
			};
		}
	} catch {
		// Fall through to the all-false safe diagnostic below.
	}
	return {
		dom_logged_in: false,
		has_login_or_signup: false,
		has_sidebar: false,
		has_user_menu: false,
	};
}

export function isLikelyChatGptPushApprovalText(text: string): boolean {
	const normalized = text.toLowerCase().replace(/\s+/g, " ").trim();
	if (!normalized) {
		return false;
	}
	const hasApproveHeading = normalized.includes("approve sign-in");
	const hasNotificationCopy = normalized.includes("sent a notification");
	const hasDeviceCopy =
		normalized.includes("chatgpt app") || normalized.includes("your devices");
	const hasResendPrompt = normalized.includes("resend prompt");
	const hasEmailFallback = normalized.includes("try with email");
	return (
		(hasApproveHeading &&
			(hasNotificationCopy || hasDeviceCopy || hasResendPrompt)) ||
		(hasNotificationCopy && hasDeviceCopy) ||
		(hasResendPrompt &&
			hasEmailFallback &&
			(hasNotificationCopy || hasDeviceCopy))
	);
}

async function hasVisibleText(page: Page, text: RegExp): Promise<boolean> {
	try {
		await page
			.getByText(text)
			.first()
			.waitFor({ state: "visible", timeout: 500 });
		return true;
	} catch {
		return false;
	}
}

async function clickFirstVisible(
	locators: Locator[],
	timeoutMs = 1000,
): Promise<boolean> {
	for (const locator of locators) {
		const candidate = locator.first();
		try {
			await candidate.waitFor({ state: "visible", timeout: timeoutMs });
			await candidate.click({ timeout: timeoutMs });
			return true;
		} catch {
			// Try the next bounded, accessible locator.
		}
	}
	return false;
}

async function isLikelyChatGptPushApprovalPage(page: Page): Promise<boolean> {
	const [
		hasApproveHeading,
		hasNotificationCopy,
		hasDeviceCopy,
		hasResendPrompt,
		hasEmailFallback,
	] = await Promise.all([
		hasVisibleText(page, APPROVE_SIGN_IN_TEXT),
		hasVisibleText(page, SENT_NOTIFICATION_TEXT),
		hasVisibleText(page, CHATGPT_DEVICE_TEXT),
		hasVisibleText(page, RESEND_PROMPT_TEXT),
		hasVisibleText(page, TRY_WITH_EMAIL_TEXT),
	]);
	return (
		(hasApproveHeading &&
			(hasNotificationCopy || hasDeviceCopy || hasResendPrompt)) ||
		(hasNotificationCopy && hasDeviceCopy) ||
		(hasResendPrompt &&
			hasEmailFallback &&
			(hasNotificationCopy || hasDeviceCopy))
	);
}

async function isChatGptSessionActiveOnPage(page: Page): Promise<boolean> {
	return await checkSession(page);
}

async function isChatGptSessionActiveFromContext(page: Page): Promise<boolean> {
	try {
		const response = await page
			.context()
			.request.get("https://chatgpt.com/api/auth/session", { timeout: 10_000 });
		if (!response.ok()) {
			return false;
		}
		const body: unknown = await response.json();
		return Boolean(
			body && typeof body === "object" && "user" in body && body.user,
		);
	} catch {
		return false;
	}
}

async function isChatGptSessionActive(
	page: Page,
	options: { allowOriginProbe?: boolean } = {},
): Promise<boolean> {
	if (await isChatGptSessionActiveOnPage(page)) {
		return true;
	}
	if (
		!options.allowOriginProbe ||
		page.url().startsWith(CHATGPT_HOME_URL) ||
		!(await isChatGptSessionActiveFromContext(page))
	) {
		return false;
	}
	// The context request shares the browser cookies and proves the session
	// without creating a competing tab. Once live, return the owner page to
	// ChatGPT so collection starts on its own origin.
	await page
		.goto(CHATGPT_HOME_URL, { waitUntil: "domcontentloaded", timeout: 30_000 })
		.catch((): undefined => undefined);
	return await isChatGptSessionActiveOnPage(page);
}

async function verifyChatGptSessionAfterOwnerAction(
	page: Page,
): Promise<boolean> {
	// The owner may finish device approval on auth.openai.com. Navigation is
	// safe only after the explicit manual action has completed.
	if (!page.url().startsWith(CHATGPT_HOME_URL)) {
		await page
			.goto(CHATGPT_HOME_URL, {
				waitUntil: "domcontentloaded",
				timeout: 30_000,
			})
			.catch((): undefined => undefined);
	}
	return await isChatGptSessionActive(page);
}

async function isStoredCredentialRejectedPage(page: Page): Promise<boolean> {
	return await hasVisibleText(page, STORED_CREDENTIAL_REJECTION_TEXT);
}

function classifyChatGptRoute(page: Page): ChatGptRouteClass {
	const maybeUrl = (page as { url?: unknown }).url;
	if (typeof maybeUrl !== "function") {
		return "unknown";
	}
	let rawUrl: string;
	try {
		rawUrl = String(maybeUrl.call(page) ?? "");
	} catch {
		return "unknown";
	}
	if (!rawUrl) {
		return "unknown";
	}
	if (rawUrl === "about:blank") {
		return "about_blank";
	}
	let url: URL;
	try {
		url = new URL(rawUrl);
	} catch {
		return "unparseable";
	}
	if (url.hostname !== "chatgpt.com") {
		return "other";
	}
	if (url.pathname === "/" || url.pathname === "") {
		return "home";
	}
	if (url.pathname.startsWith("/auth")) {
		return "auth";
	}
	if (url.pathname.startsWith("/c/")) {
		return "conversation";
	}
	return "other";
}

async function navigateAndProbeSession(page: Page): Promise<SessionAnswer> {
	await page
		.goto("https://chatgpt.com/", {
			waitUntil: "domcontentloaded",
			timeout: 30_000,
		})
		.catch((): undefined => undefined);
	await page.waitForTimeout(3000);

	const {
		active: apiSessionUser,
		attempts: apiSessionUserAttempts,
		unreachable,
	} = await checkSessionWithRetry(page);
	const domProbe = await checkLoggedInViaDOMDetails(page);
	chatGptAuthDiagnosticSink(
		chatGptAuthProbeDiagnosticMessage({
			object: "chatgpt_auth_probe",
			stage: "initial",
			api_session_user: apiSessionUser,
			api_session_user_attempts: apiSessionUserAttempts,
			...domProbe,
			route_class: classifyChatGptRoute(page),
			decision: apiSessionUser
				? "accepted_by_api_session"
				: unreachable
					? "unreachable"
					: "credential_login_required",
		}),
	);
	if (apiSessionUser) {
		return "active";
	}
	return unreachable ? "unreachable" : "inactive";
}

async function openChatGptLogin(page: Page): Promise<void> {
	await page.goto("https://chatgpt.com/auth/login", {
		waitUntil: "domcontentloaded",
		timeout: 30_000,
	});
	await page.waitForTimeout(2500);
}

async function clickIntermediateLogin(page: Page): Promise<void> {
	await clickFirstVisible([
		page.locator('[data-testid="login-button"], a[href="/auth/login"]'),
	]);
	await page.waitForTimeout(3000);
}

async function pollSessionReadiness({
	checkpoint,
	intervalMs,
	page,
	attempts,
	waitingCheckpointDetailPrefix,
	waitingCheckpointPrefix,
}: Pick<EnsureChatGptSessionArgs, "checkpoint" | "page"> & {
	readonly attempts: number;
	readonly intervalMs: number;
	readonly waitingCheckpointDetailPrefix?: string;
	readonly waitingCheckpointPrefix: string;
}): Promise<boolean> {
	for (let attempt = 0; attempt < attempts; attempt += 1) {
		await checkpoint?.(waitingCheckpointPrefix);
		await page.waitForTimeout(intervalMs);
		if ((attempt + 1) % 12 === 0) {
			await checkpoint?.(
				`${waitingCheckpointDetailPrefix ?? waitingCheckpointPrefix}-${String(attempt + 1)}`,
			);
		}
		const allowOriginProbe = attempt === 0 || (attempt + 1) % 6 === 0;
		if (await isChatGptSessionActive(page, { allowOriginProbe })) {
			return true;
		}
	}
	return false;
}

export async function handleBrowserLoginAssistance({
	assist,
	capture,
	checkpoint,
	completeAssistance,
	diagnosticMessage,
	message = CHATGPT_BROWSER_LOGIN_ASSISTANCE_MESSAGE,
	page,
	progress,
	reason = "login",
	sendInteraction,
}: Pick<
	EnsureChatGptSessionArgs,
	| "assist"
	| "capture"
	| "checkpoint"
	| "completeAssistance"
	| "page"
	| "progress"
	| "sendInteraction"
> & {
	readonly diagnosticMessage?: string;
	readonly message?: string;
	readonly reason?: ManualActionReason;
}): Promise<boolean> {
	let assistanceRequestId: string | null = null;
	if (assist) {
		assistanceRequestId = await assist({
			...chatGptBrowserLoginAssistance(),
			message,
		});
	} else {
		await progress?.(message);
	}

	if (
		await pollSessionReadiness({
			...checkpointOption(checkpoint),
			attempts: browserLoginPollAttempts(),
			intervalMs: BROWSER_LOGIN_POLL_INTERVAL_MS,
			page,
			waitingCheckpointPrefix: "chatgpt-browser-login-poll",
		})
	) {
		if (assistanceRequestId && completeAssistance) {
			await completeAssistance(assistanceRequestId, "resolved", {
				message: "ChatGPT login completed and the connector is continuing.",
			});
		}
		await progress?.("ChatGPT login completed; continuing collection.");
		return true;
	}

	if (assistanceRequestId && completeAssistance) {
		await completeAssistance(assistanceRequestId, "escalated", {
			message:
				diagnosticMessage ??
				"ChatGPT login did not complete automatically; waiting for explicit browser confirmation.",
		});
	} else if (diagnosticMessage) {
		chatGptAuthDiagnosticSink(diagnosticMessage);
		await progress?.(
			"ChatGPT sign-in is not finished yet; complete it in the browser to continue",
		);
	}

	await manualAction(
		{
			...(capture ? { capture } : {}),
			page,
			message: assist ? CHATGPT_BROWSER_LOGIN_FALLBACK_MESSAGE : message,
			reason,
			timeoutSeconds: 1800,
		},
		sendInteraction,
	);
	await page.waitForTimeout(3000);
	return await verifyChatGptSessionAfterOwnerAction(page);
}

/**
 * Hand the unexpected/Cloudflare-challenge login UI to the operator, then
 * re-probe the session. Returns `true` when the operator completed login in
 * the streaming companion (or on a host desktop) and the session is now
 * active; `false` when login still has not happened.
 *
 * This mirrors `fallbackForPostSubmitLogin` and the reddit connector's
 * captcha fallback: completing the manual step is a *signal to re-check*, not
 * an instruction to end the run. Earlier this helper threw unconditionally
 * after `manualAction` resolved, so the operator's "I completed login" click
 * always ended the run even when they had just solved the challenge — the
 * message tells them to "complete login," so the connector must honor that.
 */
async function fallbackForUnexpectedLoginUi({
	assist,
	capture,
	checkpoint,
	completeAssistance,
	page,
	progress,
	sendInteraction,
}: Pick<
	EnsureChatGptSessionArgs,
	| "assist"
	| "capture"
	| "checkpoint"
	| "completeAssistance"
	| "page"
	| "progress"
	| "sendInteraction"
>): Promise<boolean> {
	const cf = await detectCloudflareChallenge(page);
	const diagnosticMessage = cf.isChallenge
		? `Cloudflare challenge confirmed (signals: ${cf.signals.join(", ")}). Complete the "Verify you are human" check in the streaming companion, then the run will resume — or rerun with PDPP_BROWSER_HEADLESS=0 (or unset it) on a browser-capable deployment.`
		: "ChatGPT login inputs were not found and no Cloudflare challenge was detected (the login page may have changed). Complete login in the streaming companion, or rerun with PDPP_BROWSER_HEADLESS=0 (or unset it) on a browser-capable deployment.";
	return await handleBrowserLoginAssistance({
		...(assist ? { assist } : {}),
		...(capture ? { capture } : {}),
		...(checkpoint ? { checkpoint } : {}),
		...(completeAssistance ? { completeAssistance } : {}),
		diagnosticMessage,
		message: CHATGPT_BROWSER_LOGIN_FALLBACK_MESSAGE,
		page,
		...(progress ? { progress } : {}),
		reason: "captcha",
		sendInteraction,
	});
}

/**
 * Returns `true` when login is already complete (the operator finished it in
 * the streaming companion during the unexpected-UI fallback) and the caller
 * should stop the automated flow; `false` when the connector should continue
 * driving the form. Throws `chatgpt_login_unexpected_ui` only when the
 * expected inputs never appear *and* the operator's manual step did not yield
 * an active session.
 */
async function findAndFillEmail({
	assist,
	capture,
	checkpoint,
	completeAssistance,
	email,
	page,
	progress,
	sendInteraction,
}: Pick<
	EnsureChatGptSessionArgs,
	| "assist"
	| "capture"
	| "checkpoint"
	| "completeAssistance"
	| "page"
	| "progress"
	| "sendInteraction"
> & {
	readonly email: string;
}): Promise<boolean> {
	// A hidden or disabled email input is an unexpected page, not a rejected
	// credential: the 2026-10-02 run filled a hidden input, timed out, and was
	// reported as "refresh your credentials". The shared wait records what the
	// page showed at the deadline and the miss takes the unexpected-UI path.
	const emailWait = await waitForElementExpectation({
		expectation: CHATGPT_EMAIL_INPUT_EXPECTATION,
		locator: page.locator(
			'input[type="email"], input[name="username"], input[name="email"]',
		),
		sleep: (ms) => page.waitForTimeout(ms),
		step: CHATGPT_SIGN_IN_STEP,
		timeoutMs: CHATGPT_EMAIL_INPUT_WAIT_MS,
	});
	if (!emailWait.match) {
		if (
			await fallbackForUnexpectedLoginUi({
				...(assist ? { assist } : {}),
				...(capture ? { capture } : {}),
				...(checkpoint ? { checkpoint } : {}),
				...(completeAssistance ? { completeAssistance } : {}),
				page,
				...(progress ? { progress } : {}),
				sendInteraction,
			})
		) {
			return true;
		}
		throw withObservationBasis(
			new Error("chatgpt_login_unexpected_ui"),
			emailWait.observationIds,
		);
	}

	await emailWait.match.fill(email);
	await page
		.locator('button[type="submit"]:visible, input[type="submit"]:visible')
		.first()
		.click()
		.catch((): undefined => undefined);
	await page.waitForTimeout(3000);
	return false;
}

async function continueWithPasswordIfPresent(page: Page): Promise<void> {
	const clicked = await clickFirstVisible([
		page.locator(
			'button[name="intent"][value="password"], a[href*="/log-in/password"]',
		),
	]);
	if (clicked) {
		await page.waitForTimeout(3000);
	}
}

/**
 * Drive the ChatGPT app push-approval flow. Exported for focused tests of the
 * non-blocking observation poll (watchdog checkpointing, auto-resume without an
 * interaction, and escalation ordering); production reaches it via
 * `submitPasswordAndHandleSecondFactor`.
 */
export async function handlePushApproval({
	assist,
	capture,
	checkpoint,
	completeAssistance,
	page,
	progress,
	sendInteraction,
}: Pick<
	EnsureChatGptSessionArgs,
	| "assist"
	| "capture"
	| "checkpoint"
	| "completeAssistance"
	| "page"
	| "progress"
	| "sendInteraction"
>): Promise<boolean> {
	if (!(await isLikelyChatGptPushApprovalPage(page))) {
		return false;
	}

	await capture?.captureDom(page, "auth-push-approval-detected");
	let assistanceRequestId: string | null = null;
	if (assist) {
		assistanceRequestId = await assist(chatGptPushApprovalAssistance());
	} else {
		await progress?.(CHATGPT_PUSH_APPROVAL_PROGRESS_MESSAGE);
	}
	await checkpoint?.("chatgpt-push-approval-requested");
	// Non-blocking observation window: poll session readiness across the (now
	// owner-configurable) budget. The owner approves the sign-in in the ChatGPT
	// app out of band; the moment the session goes active we resolve the
	// assistance and continue — no INTERACTION, no owner click. `checkpoint` is
	// called on every iteration so the session-establishment watchdog sees
	// forward progress and does not fail the run closed even though this budget
	// exceeds its default 120s no-progress deadline (the run IS progressing — it
	// is actively probing readiness). A genuinely wedged page that hangs the
	// probe stops advancing the checkpoint, so the watchdog still catches it.
	if (
		await pollSessionReadiness({
			...checkpointOption(checkpoint),
			attempts: pushApprovalPollAttempts(),
			intervalMs: PUSH_APPROVAL_POLL_INTERVAL_MS,
			page,
			waitingCheckpointDetailPrefix: "chatgpt-push-approval-waiting",
			waitingCheckpointPrefix: "push-approval-poll",
		})
	) {
		if (assistanceRequestId && completeAssistance) {
			await completeAssistance(assistanceRequestId, "resolved", {
				message:
					"The external approval completed and the connector is continuing.",
			});
		}
		await progress?.("ChatGPT app approval accepted; continuing collection.");
		return true;
	}

	if (assistanceRequestId && completeAssistance) {
		await completeAssistance(assistanceRequestId, "escalated", {
			message:
				"External approval did not complete automatically; falling back to browser confirmation.",
		});
	}

	await manualAction(
		{
			...(capture ? { capture } : {}),
			page,
			message: CHATGPT_PUSH_APPROVAL_FALLBACK_MESSAGE,
			reason: "2fa",
			timeoutSeconds: 1800,
		},
		sendInteraction,
	);
	await page.waitForTimeout(3000);
	return await verifyChatGptSessionAfterOwnerAction(page);
}

async function handleOtpIfPresent({
	page,
	sendInteraction,
}: Pick<EnsureChatGptSessionArgs, "page" | "sendInteraction">): Promise<void> {
	const tfaIn = page
		.locator(
			'input[name="code"], input[type="tel"], input[inputmode="numeric"]',
		)
		.first();
	if (!(await tfaIn.count())) {
		return;
	}

	const resp = await sendInteraction({
		kind: "otp",
		message: "Enter the 6-digit ChatGPT verification code.",
		timeout_seconds: 300,
	});
	const code = interactionResponseCode(resp);
	if (!code) {
		return;
	}

	await tfaIn.fill(code);
	await page
		.locator('button[type="submit"]')
		.first()
		.click()
		.catch((): undefined => undefined);
	await page.waitForTimeout(5000);
}

async function submitPasswordAndHandleSecondFactor({
	assist,
	capture,
	checkpoint,
	completeAssistance,
	onCredentialSubmit,
	page,
	password,
	progress,
	sendInteraction,
}: Pick<
	EnsureChatGptSessionArgs,
	| "assist"
	| "capture"
	| "checkpoint"
	| "completeAssistance"
	| "onCredentialSubmit"
	| "page"
	| "progress"
	| "sendInteraction"
> & {
	readonly password: string;
}): Promise<boolean> {
	const passwordIn = page.locator('input[type="password"]').first();
	if (!(await passwordIn.count())) {
		throw new Error("chatgpt_login_no_password_field");
	}

	await passwordIn.fill(password);
	await page
		.locator('button[type="submit"]:visible, input[type="submit"]:visible')
		.first()
		.click()
		.catch((): undefined => undefined);
	onCredentialSubmit?.();
	await page.waitForTimeout(5000);
	await capture?.captureDom(page, "auth-after-password-submit");

	if (await isStoredCredentialRejectedPage(page)) {
		throw new Error(CHATGPT_STORED_CREDENTIAL_REJECTED_MESSAGE);
	}

	if (
		await handlePushApproval({
			...(assist ? { assist } : {}),
			...(capture ? { capture } : {}),
			...(completeAssistance ? { completeAssistance } : {}),
			...checkpointOption(checkpoint),
			page,
			...(progress ? { progress } : {}),
			sendInteraction,
		})
	) {
		return true;
	}

	await handleOtpIfPresent({ page, sendInteraction });
	return false;
}

async function waitForSubmittedLogin(page: Page): Promise<boolean> {
	for (let attempt = 0; attempt < 18; attempt += 1) {
		await page.waitForTimeout(5000);
		if (await isChatGptSessionActive(page)) {
			return true;
		}
	}
	return false;
}

async function fallbackForPostSubmitLogin({
	assist,
	capture,
	checkpoint,
	completeAssistance,
	page,
	progress,
	sendInteraction,
}: Pick<
	EnsureChatGptSessionArgs,
	| "assist"
	| "capture"
	| "checkpoint"
	| "completeAssistance"
	| "page"
	| "progress"
	| "sendInteraction"
>): Promise<boolean> {
	return await handleBrowserLoginAssistance({
		...(assist ? { assist } : {}),
		...(capture ? { capture } : {}),
		...(checkpoint ? { checkpoint } : {}),
		...(completeAssistance ? { completeAssistance } : {}),
		diagnosticMessage:
			"ChatGPT login submitted but session still is not active. Use the streaming companion to complete login (Cloudflare challenge, 2FA, etc.). The import continues automatically once ChatGPT confirms the session.",
		message: CHATGPT_BROWSER_LOGIN_FALLBACK_MESSAGE,
		page,
		...(progress ? { progress } : {}),
		reason: "login",
		sendInteraction,
	});
}

/**
 * Drive the password form, second-factor (push approval / OTP), and the
 * post-submit confirmation / manual fallback once the login UI is present and
 * the email step has been completed. Returns `true` when the session is active;
 * throws `chatgpt_login_post_submit_failed` only when every path has been
 * exhausted without an active session. Extracted from `ensureChatGptSession`
 * to keep that entrypoint's branching legible.
 */
async function driveLoginFormAndConfirm({
	assist,
	capture,
	checkpoint,
	completeAssistance,
	onCredentialSubmit,
	page,
	password,
	progress,
	sendInteraction,
}: Pick<
	EnsureChatGptSessionArgs,
	| "assist"
	| "capture"
	| "checkpoint"
	| "completeAssistance"
	| "onCredentialSubmit"
	| "page"
	| "progress"
	| "sendInteraction"
> & {
	readonly password: string;
}): Promise<boolean> {
	await continueWithPasswordIfPresent(page);
	const hooks = sessionAssistanceHooks({
		assist,
		capture,
		checkpoint,
		completeAssistance,
		progress,
	});

	if (
		await submitPasswordAndHandleSecondFactor({
			...hooks,
			...(onCredentialSubmit ? { onCredentialSubmit } : {}),
			page,
			password,
			sendInteraction,
		})
	) {
		return true;
	}

	if (await waitForSubmittedLogin(page)) {
		return true;
	}

	if (
		await fallbackForPostSubmitLogin({
			...hooks,
			page,
			sendInteraction,
		})
	) {
		return true;
	}

	throw new Error("chatgpt_login_post_submit_failed");
}

async function repairWithManualBrowserLogin({
	assist,
	capture,
	checkpoint,
	completeAssistance,
	credentialReason,
	page,
	progress,
	sendInteraction,
}: Pick<
	EnsureChatGptSessionArgs,
	| "assist"
	| "capture"
	| "checkpoint"
	| "completeAssistance"
	| "page"
	| "progress"
	| "sendInteraction"
> & {
	/** Set when this connection had no stored sign-in pair; changes the copy. */
	readonly credentialReason?: string | undefined;
}): Promise<boolean> {
	await openChatGptLogin(page);
	return await handleBrowserLoginAssistance({
		...(assist ? { assist } : {}),
		...(capture ? { capture } : {}),
		...checkpointOption(checkpoint),
		...(completeAssistance ? { completeAssistance } : {}),
		...(credentialReason
			? {
					message:
						"No saved ChatGPT sign-in is available, so sign in to ChatGPT in the secure browser.",
				}
			: {}),
		page,
		...(progress ? { progress } : {}),
		reason: "login",
		sendInteraction,
	});
}

async function driveStoredCredentialAuthRepair({
	assist,
	capture,
	checkpoint,
	completeAssistance,
	email,
	onCredentialSubmit,
	page,
	password,
	progress,
	sendInteraction,
}: Pick<
	EnsureChatGptSessionArgs,
	| "assist"
	| "capture"
	| "checkpoint"
	| "completeAssistance"
	| "onCredentialSubmit"
	| "page"
	| "progress"
	| "sendInteraction"
> & {
	readonly email: string;
	readonly password: string;
}): Promise<boolean> {
	await openChatGptLogin(page);
	await clickIntermediateLogin(page);
	// If the expected login UI is missing (e.g. a Cloudflare challenge), the
	// operator completes login in the streaming companion. When that succeeds we
	// stop here instead of driving the password form against an already
	// authenticated page.
	if (
		await findAndFillEmail({
			...(assist ? { assist } : {}),
			...(capture ? { capture } : {}),
			...checkpointOption(checkpoint),
			...(completeAssistance ? { completeAssistance } : {}),
			email,
			page,
			...(progress ? { progress } : {}),
			sendInteraction,
		})
	) {
		return true;
	}

	return await driveLoginFormAndConfirm({
		...(assist ? { assist } : {}),
		...(capture ? { capture } : {}),
		...checkpointOption(checkpoint),
		...(completeAssistance ? { completeAssistance } : {}),
		...(onCredentialSubmit ? { onCredentialSubmit } : {}),
		page,
		password,
		...(progress ? { progress } : {}),
		sendInteraction,
	});
}

async function signInToChatGpt({
	assist,
	allowInteractiveAuthRepair,
	capture,
	checkpoint,
	completeAssistance,
	context: _context,
	credentials,
	onCredentialSubmit,
	page,
	progress,
	sendInteraction,
}: EnsureChatGptSessionArgs): Promise<boolean> {
	const answer = await navigateAndProbeSession(page);
	if (answer === "active") {
		return true;
	}
	if (answer === "unreachable") {
		await progress?.("ChatGPT could not be reached");
		throw new Error(CHATGPT_UNREACHABLE_MESSAGE);
	}

	const interactiveAuthRepairAllowed =
		allowInteractiveAuthRepair ?? chatGptAllowsInteractiveAuthRepair();
	if (!interactiveAuthRepairAllowed) {
		chatGptAuthDiagnosticSink(
			"ChatGPT session is not active; automatic refresh will not start interactive auth repair.",
		);
		await progress?.("ChatGPT needs you to sign in again");
		throw new Error(CHATGPT_SESSION_REQUIRED_NON_INTERACTIVE_MESSAGE);
	}

	// Connection-scoped, never ambient: `credentials` belongs to the ONE
	// connection this run is for. See `login-credentials.ts` for why reading
	// process.env here is banned (scripts/check-no-direct-credential-env.ts).
	const resolved = resolveLoginCredentials(
		credentials,
		CHATGPT_LOGIN_FIELDS,
		"chatgpt",
	);
	const hooks = sessionAssistanceHooks({
		assist,
		capture,
		checkpoint,
		completeAssistance,
		progress,
	});
	if (resolved.kind === "absent") {
		// No reusable session AND no stored credential. Reaching this point means the
		// connection is browser-session-bound (a static-secret-BOUND connection with
		// no usable credential fails closed in `resolveStaticSecretRunEnv` before the
		// run starts, so it never gets here). A browser-session connection — e.g. one
		// that logs in via SSO through the browser — repairs by session repair, so
		// the interactive browser login IS the correct owner-mediated repair here.
		// (Binding-first repair selection is owned by the connection-health
		// projection + console routing; see route-credentialless-repair-to-capture.)
		// The reason still LEADS the copy even on the SSO path: an owner who did
		// intend to store a credential must be able to see that none reached this
		// run, rather than reading it as a routine browser-session repair.
		if (
			await repairWithManualBrowserLogin({
				...hooks,
				credentialReason: resolved.reason,
				page,
				sendInteraction,
			})
		) {
			return true;
		}
		throw new Error("chatgpt_login_post_submit_failed");
	}

	const { password, username: email } = resolved;
	return await driveStoredCredentialAuthRepair({
		...hooks,
		email,
		...(onCredentialSubmit ? { onCredentialSubmit } : {}),
		page,
		password,
		sendInteraction,
	});
}

export const ensureChatGptSession = hideTypedValues(signInToChatGpt);
