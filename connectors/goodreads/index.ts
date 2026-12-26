#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Goodreads: the books, shelves, ratings, reviews, dates and highlights on a
 * person's own account, read in their own signed-in browser session. Goodreads
 * offers no public API, key or feed for them.
 *
 * This file is the entry: signing in, pacing and the runtime configuration.
 *   - sign-in.ts     the optional saved sign-in
 *   - collector.ts   the order of a run, and the account profile
 *   - library.ts     books, shelves and the reading summary
 *   - highlights.ts  highlights and notes
 *   - stream.ts      saved state, deletions, coverage and stopping
 *   - fetcher.ts     page requests, retries and challenges
 *   - graphql.ts     the API that Goodreads' own book pages call
 *   - parsers.ts     Goodreads' pages to plain data
 *
 * Name, username, email, gender, location, about-me and friends are never read
 * into a record.
 *
 * Robots: goodreads.com disallows /review/list for crawlers. This reads a
 * person's own list in their own session, one request at a time.
 *
 * Reachability probe: exempt. Every page needs a signed-in session (the
 * browser-automation-behind-a-login-wall case in CONNECTOR-CHECKLIST.md).
 */

import { isMainModule } from "@pdpp/connector-protocol";
import type { Page } from "playwright";
import { resolveLoginCredentials } from "../../packages/polyfill-connectors/src/auto-login/login-credentials.ts";
import {
	type ManualActionReason,
	manualBrowserLogin,
} from "../../packages/polyfill-connectors/src/browser-handoff.ts";
import { createConnectorHttpGovernor } from "../../packages/polyfill-connectors/src/connector-http-governor.ts";
import type {
	BrowserCollectContext,
	EnsureSessionArgs,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	createConnectorFailure,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import type { ProviderPacingProfile } from "../../packages/polyfill-connectors/src/provider-profile.ts";
import type { RunBudget } from "../../packages/polyfill-connectors/src/run-budget.ts";
import { startRunWallClockBudget } from "../../packages/polyfill-connectors/src/run-wall-clock-budget.ts";
import { collectGoodreads } from "./collector.ts";
import {
	type GoodreadsHttp,
	GoodreadsRetryBudget,
	MAX_ATTEMPTS,
	MAX_RETRY_AFTER_MS,
	RETRY_BASE_DELAY_MS,
} from "./fetcher.ts";
import { ORIGIN } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import {
	type AutomaticSignInOutcome,
	attemptAutomaticSignIn,
	fallbackExplanation,
	fallbackHandoffReason,
	GOODREADS_LOGIN_FIELDS,
} from "./sign-in.ts";
import type { GoodreadsCollectContext } from "./stream.ts";

export const LOGIN_URL = `${ORIGIN}/user/sign_in`;
const LIST_URL = `${ORIGIN}/review/list`;
/** Deadline for the in-page sign-in probe; its fetch aborts at this point. */
const PAGE_PROBE_TIMEOUT_MS = 15_000;
export const SIGN_IN_MESSAGE =
	"Sign in to Goodreads (any method), tick Keep me signed in, then return here.";

export const CODE_MESSAGE =
	"Goodreads is asking for a verification code to finish signing in. Enter the code from your authenticator app, text message or email.";
const CODE_RE = /^\d{4,10}$/;

const OWN_LIST_PATH_RE = /^\/review\/list\/\d+/;
const SIGN_IN_PATH_RE = /^\/(?:user\/sign_in|ap\/signin|sign_in)/;

/** What the in-page probe fetch returns. It never throws: PageShim turns a throw into null. */
type PageProbe =
	| { kind: "wrong_origin" | "network_error" }
	| {
			kind: "response";
			blank: boolean;
			hasSignOut: boolean;
			status: number;
			url: string;
			waf: string;
	  };

function pathnameOf(url: string): string | null {
	try {
		return new URL(url).pathname;
	} catch {
		return null;
	}
}

/**
 * Whether the page's own goodreads.com session is signed in, asked from
 * inside the page, without navigating (so it is safe on the PageShim host and
 * while a person is part way through signing in). Signed in, `/review/list`
 * redirects to `/review/list/<id>-<name>` and the page carries a sign-out
 * link; signed out it redirects to the sign-in page. A page on another
 * origin, a network failure, an empty body or a WAF challenge answers false.
 */
export async function probeGoodreadsPage(
	page: Pick<Page, "evaluate">,
	timeoutMs: number = PAGE_PROBE_TIMEOUT_MS,
): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		// A response whose body never finishes must not hold the sign-in check
		// open: the in-page fetch aborts, and the host stops waiting too.
		const asked = page.evaluate(
			async ([origin, budgetMs]) => {
				if (location.origin !== origin) return { kind: "wrong_origin" };
				try {
					const response = await fetch("/review/list", {
						credentials: "include",
						headers: { Accept: "text/html,application/xhtml+xml" },
						signal: AbortSignal.timeout(Number(budgetMs)),
					});
					const body = await response.text();
					return {
						kind: "response",
						blank: body.trim() === "",
						hasSignOut: body.includes("/user/sign_out"),
						status: response.status,
						url: response.url,
						waf: response.headers.get("x-amzn-waf-action") ?? "",
					};
				} catch {
					return { kind: "network_error" };
				}
			},
			[ORIGIN, timeoutMs] as const,
		);
		const result = (await Promise.race([
			asked,
			new Promise<null>((resolve) => {
				timer = setTimeout(() => resolve(null), timeoutMs * 2);
			}),
		])) as PageProbe | null;
		// A WAF challenge can answer 200 at the asked-for URL with an empty
		// body, so the URL alone does not prove the page was served.
		if (
			result?.kind !== "response" ||
			result.status !== 200 ||
			result.blank ||
			result.waf !== ""
		) {
			return false;
		}
		const path = pathnameOf(result.url);
		if (path === null || SIGN_IN_PATH_RE.test(path)) return false;
		return OWN_LIST_PATH_RE.test(path) || result.hasSignOut;
	} catch {
		return false;
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/**
 * Whether the browser profile holds a signed-in Goodreads session. Asks over
 * the browser context's cookie jar first: it works from any origin and never
 * navigates, so it is safe mid sign-in on another site (Amazon, Google). When
 * Goodreads answers that request with something other than a clear yes or
 * no (a WAF challenge needs a real page load), the page's own fetch decides.
 */
export async function probeGoodreadsSession(
	page: Pick<Page, "context" | "evaluate">,
): Promise<boolean> {
	try {
		// The redirect itself answers the question: signed in, /review/list
		// redirects to /review/list/<id>-<name>; signed out, to the sign-in
		// page. Reading it without following keeps the probe to one request,
		// the same request the collector's user-id lookup makes, so a recorded
		// scenario can answer it.
		const response = await page.context().request.get(LIST_URL, {
			maxRedirects: 0,
			timeout: 15_000,
		});
		try {
			const status = response.status();
			const location = response.headers().location;
			const path =
				status >= 300 && status < 400 && location
					? pathnameOf(new URL(location, ORIGIN).toString())
					: status === 200
						? pathnameOf(response.url())
						: null;
			if (path !== null) {
				if (OWN_LIST_PATH_RE.test(path)) return true;
				if (SIGN_IN_PATH_RE.test(path)) return false;
			}
		} finally {
			await response.dispose();
		}
	} catch {
		// Fall through to the page's own answer.
	}
	return probeGoodreadsPage(page);
}

/**
 * Ask for Goodreads' verification code through the runtime, which shows the
 * question on the run page. Null when the person cancels, the
 * question times out, or the answer is not a code.
 */
export async function requestVerificationCode(
	sendInteraction: EnsureSessionArgs["sendInteraction"],
): Promise<string | null> {
	const answer = await sendInteraction({
		kind: "otp",
		message: CODE_MESSAGE,
		schema: {
			properties: { code: { pattern: CODE_RE.source, type: "string" } },
			required: ["code"],
			type: "object",
		},
		// Codes are short-lived; past this, the browser handoff takes over.
		timeout_seconds: 600,
	});
	const code = answer.status === "success" ? answer.data?.code?.trim() : "";
	return code && CODE_RE.test(code) ? code : null;
}

/**
 * Session order: a live session first; then, with a saved email and password,
 * one automatic sign-in; then the browser handoff, where the person signs in.
 * When the automatic step falls back, its explanation leads the message.
 */
export async function ensureGoodreadsSession(
	args: EnsureSessionArgs,
): Promise<void> {
	const {
		assist,
		capture,
		checkpoint,
		completeAssistance,
		credentials,
		onCredentialSubmit,
		page,
		sendInteraction,
	} = args;
	if (await probeGoodreadsSession(page)) return;

	let message = SIGN_IN_MESSAGE;
	let reason: ManualActionReason = "login";
	let onSignInPage = false;
	const saved = resolveLoginCredentials(
		credentials,
		GOODREADS_LOGIN_FIELDS,
		"goodreads",
	);
	if (saved.kind === "resolved") {
		// A page error must still reach the handoff.
		const outcome = await attemptAutomaticSignIn({
			checkpoint,
			loginUrl: LOGIN_URL,
			onCredentialSubmit,
			page,
			password: saved.password,
			probe: () => probeGoodreadsSession(page),
			requestCode: () => requestVerificationCode(sendInteraction),
			username: saved.username,
		}).catch(
			(): AutomaticSignInOutcome => ({
				kind: "fallback",
				reason: "unrecognized_page",
			}),
		);
		if (outcome.kind === "signed_in") return;
		message = `${fallbackExplanation(outcome.reason)} ${SIGN_IN_MESSAGE}`;
		reason = fallbackHandoffReason(outcome.reason);
		// A CAPTCHA, code or rejected-password page is where the person finishes;
		// leave it in place. Any other fallback restarts from the sign-in page.
		onSignInPage =
			outcome.reason === "captcha" ||
			outcome.reason === "verification" ||
			outcome.reason === "code_rejected" ||
			outcome.reason === "rejected_credentials";
	}
	if (!onSignInPage) {
		await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded" });
	}
	const ready = await manualBrowserLogin({
		assist,
		capture,
		completeAssistance,
		isProbeSuccessful: (ok) => ok === true,
		message,
		page,
		probe: () => probeGoodreadsSession(page),
		readinessProbe: probeGoodreadsSession,
		readinessProbeOnHandoffPage: true,
		reason,
		sendInteraction,
		timeoutSeconds: 30 * 60,
	});
	if (!ready) {
		throw createConnectorFailure(
			"goodreads_session_missing",
			"Goodreads is not signed in.",
			{ retryable: true },
		);
	}
}

/**
 * The wait (ms) between requests at the start of every run. The governor
 * speeds up from here toward the profile's ceiling while Goodreads answers. A
 * learned rate is not saved: runs are a day apart, too long to trust it.
 */
export const GOODREADS_PACING_INITIAL_INTERVAL_MS = 2000;

/**
 * Goodreads — 1000ms (60 req/min). Goodreads publishes no rate limit, so the
 * ceiling matches GroupMe's, another undocumented provider. The governor backs
 * off on 429, 5xx and Retry-After.
 */
export function goodreadsPacingProfile(): ProviderPacingProfile {
	return { pacingMinIntervalMs: 1000 };
}

export interface GoodreadsHttpOptions {
	now?: () => number;
	random?: () => number;
	/** The wait before a retry; defaults to `sleep`. */
	retrySleep?: (ms: number) => void | Promise<void>;
	/** The wait before each request. */
	sleep?: (ms: number) => void | Promise<void>;
}

/** The run's one governor, which every request to Goodreads goes through. */
export function createGoodreadsHttp(
	options: GoodreadsHttpOptions = {},
): GoodreadsHttp {
	const retryBudget = new GoodreadsRetryBudget();
	const now = options.now ?? Date.now;
	const governor = createConnectorHttpGovernor({
		baseDelayMs: RETRY_BASE_DELAY_MS,
		maxAttempts: MAX_ATTEMPTS,
		maxRetryAfterMs: MAX_RETRY_AFTER_MS,
		name: "goodreads",
		pacingInitialIntervalMs: GOODREADS_PACING_INITIAL_INTERVAL_MS,
		profile: goodreadsPacingProfile(),
		now,
		retryBudget,
		...(options.random === undefined ? {} : { random: options.random }),
		...(options.retrySleep === undefined
			? {}
			: { retrySleep: options.retrySleep }),
		...(options.sleep === undefined ? {} : { sleep: options.sleep }),
	});
	return { governor, retryBudget };
}

/**
 * The desktop and PageShim entry. Tests pass their own governor on a fake
 * clock, and their own budget.
 */
export function collect(
	ctx: GoodreadsCollectContext,
	http: GoodreadsHttp = createGoodreadsHttp(),
	budget: Pick<RunBudget, "shouldStop"> = startRunWallClockBudget(),
): Promise<void> {
	return collectGoodreads(ctx, http, budget);
}

/**
 * The `runConnector` options, exported so the startup contract is testable.
 */
export const CONNECTOR_CONFIG = {
	name: "goodreads",
	validateRecord,
	// The saved sign-in is optional: with none, the person signs in through the
	// browser handoff and the run never asks for a credential.
	auth: {
		kind: "env" as const,
		required: ["GOODREADS_USERNAME", "GOODREADS_PASSWORD"],
	},
	authOptional: true,
	browser: { profileName: "goodreads" },
	ensureSession: ensureGoodreadsSession,
	probeSession: ({ page }: { page: Pick<Page, "context" | "evaluate"> }) =>
		probeGoodreadsSession(page),
	probeSessionIsAuthoritative: true,
	// StreamWriter.deleteSaved marks a record Goodreads no longer has.
	isTombstone: (_stream: string, data: Record<string, unknown>) =>
		data.deleted === true,
	collect: (ctx: BrowserCollectContext) => collect(ctx),
};

if (isMainModule(import.meta.url)) {
	runConnector(CONNECTOR_CONFIG);
}
