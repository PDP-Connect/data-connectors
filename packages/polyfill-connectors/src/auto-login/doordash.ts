// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * DoorDash automated session management.
 *
 * Strategy (mirrors `amazon.ts`):
 *   1. Probe session by navigating to /orders and checking the browser stayed
 *      there.
 *   2. If dead, drive DoorDash's own multi-step sign-in form: email field →
 *      "Continue" → password field → "Log In". Confirmed multi-step shape
 *      from the legacy scraper (data-connectors/doordash/doordash-playwright.js).
 *   3. DoorDash sits behind Cloudflare bot protection (same legacy-scraper
 *      note) and may also present Google/Apple SSO buttons on the same
 *      form — if the expected email/password fields never render, hand off
 *      to the operator rather than guessing at an SSO flow this connector
 *      does not drive.
 *
 * No live DoorDash account exists for this lane yet — every selector below
 * is a best-effort port of the legacy scraper's own selectors (which used
 * the same "try several candidate selectors" pattern because DoorDash's own
 * form field ids are not documented). Selectors MUST be re-verified against
 * a live login before this connector is promoted past `development`.
 */

import type {
	AssistanceCompletionStatus,
	AssistanceRequest,
} from "@pdpp/connector-protocol/connector-runtime-protocol";
import type { BrowserContext, Locator, Page } from "playwright";
import { manualBrowserLogin } from "../browser-handoff.ts";
import type {
	InteractionRequest,
	InteractionResponse,
	SessionCheckpointFn,
} from "../connector-runtime.ts";
import type { CaptureSession } from "../fixture-capture.ts";
import {
	type LoginCredentialFields,
	resolveLoginCredentials,
} from "./login-credentials.ts";
import { hideTypedValues } from "./typed-values.ts";

export const DOORDASH_LOGIN_FIELDS: LoginCredentialFields = {
	password: ["DOORDASH_PASSWORD"],
	username: ["DOORDASH_USERNAME"],
};

const ORDERS_URL = "https://www.doordash.com/orders";
const ORDERS_PAGE_RE =
	/^https:\/\/www\.doordash\.com\/(?:[a-z]{2}-[A-Z]{2}\/)?orders\/?(?:[?#]|$)/;

/** Only the orders page shows a signed-in session. DoorDash sends a signed-out
 *  browser to `identity.doordash.com` or `/consumer/login`; a failed load or
 *  any other page proves nothing. A language may come before the path. */
export function isOrdersPageUrl(url: string): boolean {
	return ORDERS_PAGE_RE.test(url);
}

const CONTINUE_BUTTON_TEXT = /^(continue|continue to log in|next|sign in)$/i;
const SUBMIT_BUTTON_TEXT = /^(log in|sign in|submit)$/i;

const noopCheckpoint: SessionCheckpointFn = () => Promise.resolve();

interface EnsureDoorDashSessionArgs {
	assist?: ((req: AssistanceRequest) => Promise<string>) | undefined;
	capture?: CaptureSession | null;
	checkpoint?: SessionCheckpointFn;
	completeAssistance?:
		| ((
				assistanceRequestId: string,
				status: AssistanceCompletionStatus,
				extra?: { message?: string },
		  ) => Promise<void>)
		| undefined;
	context: BrowserContext;
	credentials?: Readonly<Record<string, string | undefined>> | undefined;
	fieldTimeoutMs?: number | undefined;
	onCredentialSubmit?: () => void;
	page: Page;
	sendInteraction: (req: InteractionRequest) => Promise<InteractionResponse>;
}

async function fillWhenVisible(
	page: Page,
	locator: Locator,
	value: string,
	{ timeout = 15_000 }: { timeout?: number } = {},
): Promise<boolean> {
	const start = Date.now();
	while (Date.now() - start < timeout) {
		const n = await locator.count().catch((): number => 0);
		for (let i = 0; i < n; i += 1) {
			const el = locator.nth(i);
			if (await el.isVisible().catch((): boolean => false)) {
				await el.fill(value);
				return true;
			}
		}
		await page.waitForTimeout(200);
	}
	throw new Error("no visible match for locator within timeout");
}

function isMissingVisibleFieldError(error: unknown): boolean {
	return (
		error instanceof Error &&
		error.message === "no visible match for locator within timeout"
	);
}

/** Probe whether the persistent profile already has a live DoorDash session
 *  by navigating to /orders and confirming the browser stayed there. */
async function probeDoorDashSession(page: Page): Promise<boolean> {
	await page
		.goto(ORDERS_URL, { waitUntil: "domcontentloaded", timeout: 30_000 })
		.catch((): undefined => undefined);
	await page.waitForTimeout(2500);
	return isOrdersPageUrl(page.url());
}

async function requestManualLoginForChallenge({
	assist,
	capture,
	completeAssistance,
	page,
	reason,
	sendInteraction,
}: Pick<
	EnsureDoorDashSessionArgs,
	"assist" | "capture" | "completeAssistance" | "page" | "sendInteraction"
> & {
	readonly reason: string;
}): Promise<boolean> {
	return await waitForManualLogin({
		...(assist ? { assist } : {}),
		...(capture ? { capture } : {}),
		...(completeAssistance ? { completeAssistance } : {}),
		handoffReason: "captcha",
		message:
			`DoorDash did not render the expected sign-in form (${reason}). ` +
			"This usually means Cloudflare is showing a challenge, or the account uses Google/Apple sign-in this connector does not drive. " +
			"If this run opened a visible browser, complete DoorDash sign-in there and respond success. " +
			"If it is headless, cancel this interaction and rerun with PDPP_BROWSER_HEADLESS=0 (or unset it) on a browser-capable deployment.",
		page,
		sendInteraction,
	});
}

async function requestManualLoginWithoutCredentials({
	assist,
	capture,
	completeAssistance,
	credentialReason,
	page,
	sendInteraction,
}: Pick<
	EnsureDoorDashSessionArgs,
	"assist" | "capture" | "completeAssistance" | "page" | "sendInteraction"
> & {
	readonly credentialReason: string;
}): Promise<boolean> {
	return await waitForManualLogin({
		...(assist ? { assist } : {}),
		...(capture ? { capture } : {}),
		...(completeAssistance ? { completeAssistance } : {}),
		handoffReason: "login",
		message:
			`${credentialReason} ` +
			"Alternatively, sign in to DoorDash in the secure browser (email/password, Google, or Apple) and complete any CAPTCHA there, then respond success.",
		page,
		sendInteraction,
	});
}

async function waitForManualLogin({
	assist,
	capture,
	completeAssistance,
	handoffReason,
	message,
	page,
	sendInteraction,
}: Pick<
	EnsureDoorDashSessionArgs,
	"assist" | "capture" | "completeAssistance" | "page" | "sendInteraction"
> & {
	readonly handoffReason: "captcha" | "login";
	readonly message: string;
}): Promise<boolean> {
	return await manualBrowserLogin({
		...(assist ? { assist } : {}),
		...(capture ? { capture } : {}),
		...(completeAssistance ? { completeAssistance } : {}),
		isProbeSuccessful: (ready) => ready,
		message,
		page,
		probe: async () => {
			await page.waitForTimeout(3000);
			return await probeDoorDashSession(page);
		},
		readinessProbe: (readinessPage) => probeDoorDashSession(readinessPage),
		reason: handoffReason,
		sendInteraction,
		timeoutSeconds: 1800,
	});
}

async function ensureManualSessionWithoutCredentials({
	assist,
	capture,
	checkpoint,
	completeAssistance,
	credentialReason,
	page,
	sendInteraction,
}: Pick<
	EnsureDoorDashSessionArgs,
	"assist" | "capture" | "completeAssistance" | "page" | "sendInteraction"
> & {
	checkpoint: SessionCheckpointFn;
	readonly credentialReason: string;
}): Promise<boolean> {
	await checkpoint("doordash-signin-manual-required");
	if (
		await requestManualLoginWithoutCredentials({
			...(assist ? { assist } : {}),
			...(capture ? { capture } : {}),
			...(completeAssistance ? { completeAssistance } : {}),
			credentialReason,
			page,
			sendInteraction,
		})
	) {
		return true;
	}
	throw new Error("doordash_login_manual_incomplete");
}

async function fillOrHandleChallenge({
	assist,
	capture,
	completeAssistance,
	fieldTimeoutMs = 15_000,
	locator,
	page,
	reason,
	sendInteraction,
	value,
}: Pick<
	EnsureDoorDashSessionArgs,
	"assist" | "capture" | "completeAssistance" | "page" | "sendInteraction"
> & {
	readonly locator: Locator;
	readonly fieldTimeoutMs?: number | undefined;
	readonly reason: string;
	readonly value: string;
}): Promise<"filled" | "recovered"> {
	try {
		await fillWhenVisible(page, locator, value, { timeout: fieldTimeoutMs });
		return "filled";
	} catch (error) {
		if (!isMissingVisibleFieldError(error)) {
			throw error;
		}
		if (
			await requestManualLoginForChallenge({
				...(assist ? { assist } : {}),
				...(capture ? { capture } : {}),
				...(completeAssistance ? { completeAssistance } : {}),
				page,
				reason,
				sendInteraction,
			})
		) {
			return "recovered";
		}
		throw new Error("doordash_login_unexpected_ui", { cause: error });
	}
}

async function clickButtonWithText(page: Page, pattern: RegExp): Promise<void> {
	const buttons = page.locator("button");
	const count = await buttons.count().catch((): number => 0);
	for (let i = 0; i < count; i += 1) {
		const btn = buttons.nth(i);
		const text = (await btn.innerText().catch((): string => "")).trim();
		if (pattern.test(text)) {
			await btn.click().catch((): undefined => undefined);
			return;
		}
	}
	await page
		.locator('button[type="submit"]')
		.first()
		.click()
		.catch((): undefined => undefined);
}

async function signInToDoorDash({
	assist,
	capture,
	checkpoint = noopCheckpoint,
	completeAssistance,
	context: _context,
	credentials,
	fieldTimeoutMs,
	onCredentialSubmit,
	page,
	sendInteraction,
}: EnsureDoorDashSessionArgs): Promise<boolean> {
	await checkpoint("doordash-auth-probe");
	if (await probeDoorDashSession(page)) {
		await checkpoint("doordash-session-already-live");
		return true;
	}

	const resolved = resolveLoginCredentials(
		credentials,
		DOORDASH_LOGIN_FIELDS,
		"doordash",
	);
	if (resolved.kind === "absent") {
		return await ensureManualSessionWithoutCredentials({
			...(assist ? { assist } : {}),
			...(capture ? { capture } : {}),
			checkpoint,
			...(completeAssistance ? { completeAssistance } : {}),
			credentialReason: resolved.reason,
			page,
			sendInteraction,
		});
	}
	const { password, username: email } = resolved;

	await page.goto("https://www.doordash.com/consumer/login/", {
		waitUntil: "domcontentloaded",
		timeout: 30_000,
	});
	await page.waitForTimeout(2000);
	await checkpoint("doordash-signin-loaded");

	// Email step. DoorDash's login form uses `input[name="email"]` on the
	// legacy scraper's own selector list; fall back to type/id heuristics
	// for the same reason amazon.ts tries multiple candidate selectors.
	const emailStep = await fillOrHandleChallenge({
		...(assist ? { assist } : {}),
		...(capture ? { capture } : {}),
		...(completeAssistance ? { completeAssistance } : {}),
		fieldTimeoutMs,
		locator: page.locator(
			'input[name="email"], input[type="email"], input[autocomplete="email"]',
		),
		page,
		reason: "sign-in form did not render",
		sendInteraction,
		value: email,
	});
	if (emailStep === "recovered") {
		return true;
	}
	await clickButtonWithText(page, CONTINUE_BUTTON_TEXT);
	await page.waitForTimeout(3000);
	await checkpoint("doordash-email-submit");

	// Password step — appears after the Continue click (multi-step form).
	const passwordStep = await fillOrHandleChallenge({
		...(assist ? { assist } : {}),
		...(capture ? { capture } : {}),
		...(completeAssistance ? { completeAssistance } : {}),
		fieldTimeoutMs,
		locator: page.locator('input[name="password"], input[type="password"]'),
		page,
		reason: "password form did not render",
		sendInteraction,
		value: password,
	});
	if (passwordStep === "recovered") {
		return true;
	}
	await clickButtonWithText(page, SUBMIT_BUTTON_TEXT);
	onCredentialSubmit?.();
	await page.waitForTimeout(5000);
	await checkpoint("doordash-password-submit");

	await checkpoint("doordash-final-verify");
	if (await probeDoorDashSession(page)) {
		return true;
	}
	if (
		await requestManualLoginForChallenge({
			...(assist ? { assist } : {}),
			...(capture ? { capture } : {}),
			...(completeAssistance ? { completeAssistance } : {}),
			page,
			reason: "automated sign-in did not complete",
			sendInteraction,
		})
	) {
		return true;
	}
	throw new Error("doordash_login_incomplete_after_submit");
}

export const ensureDoorDashSession = hideTypedValues(signInToDoorDash);
