// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Venmo automated session management.
 *
 * Ground truth: /tmp/venmo-provider-path-audit-0810.md. Venmo's internal
 * `api.venmo.com` JSON API rejects a synthetic, per-run `device-id` sent
 * over raw HTTP with a hardcoded User-Agent — a documented, multi-year
 * device/session-trust anti-automation gate (github.com/mmohades/Venmo
 * issue #86). The fix is architectural, not a retry: authenticate through
 * a real, owner-driven browser session (same pattern as `reddit`/`amazon`)
 * and read the same JSON endpoints through `page.evaluate(fetch)` under
 * that session's real cookies — no synthetic device identity, no spoofed
 * User-Agent, full Patchright stealth inherited for free.
 *
 * Flow:
 *   1. Probe — page-context fetch to `/account` with `credentials:
 *      "include"`; a 2xx with a `user.id` means the session is live.
 *   2. If dead and setup-supplied credentials are available, drive
 *      venmo.com's own sign-in form (assists login only; never a
 *      substitute for it — the owner may still see a device-approval or
 *      SMS/2FA prompt Venmo serves to its own web app).
 *   3. If dead and no credentials are set, hand the page to the owner via
 *      `manual_action` and re-probe once they respond.
 *   4. OTP: Venmo's web sign-in renders its own 6-digit code input when it
 *      wants SMS/email verification; surfaced via `sendInteraction`, same
 *      shape as reddit/amazon's OTP handoff.
 */

import type {
	AssistanceCompletionStatus,
	AssistanceRequest,
	ProgressExtra,
} from "@pdpp/connector-protocol/connector-runtime-protocol";
import { redactTransportDetail } from "@pdpp/connector-protocol/http-retry";
import type { Locator, Page } from "playwright";
import {
	DEADLINE_TIMEOUT,
	manualBrowserLogin,
	withDeadline,
} from "../browser-handoff.ts";
import { connectorDiagnostic } from "../connector-diagnostic.ts";
import type {
	InteractionRequest,
	InteractionResponse,
	SessionCheckpointFn,
} from "../connector-runtime.ts";
import type { CaptureSession, LocatorProbe } from "../fixture-capture.ts";
import { locatorIsVisible } from "./locator-helpers.ts";
import { hideTypedValues } from "./typed-values.ts";

/** Same bound `index.ts`'s `errorDetail` applies after redaction — keeps one link short and legible without truncating mid-token. */
const PROBE_TRANSPORT_DETAIL_MAX = 200;

/**
 * Per-probe bounds for the page-context account probe — see
 * {@link probeVenmoAccount}. The outer (`evaluate`) bound is deliberately
 * longer than the inner (`fetch`) one so a healthy page reports its own abort
 * as a clean transport error rather than racing the outer deadline.
 */
const PROBE_FETCH_TIMEOUT_MS = 8000;
const PROBE_EVALUATE_TIMEOUT_MS = 12_000;

/**
 * Fault-class name for a transport failure discovered by the PRE-submit
 * session probe — see {@link probeVenmoAccount}'s B4 doc for why this must
 * stay distinct from the post-submit name below.
 */
export const VENMO_PROBE_TRANSPORT_ERROR = "venmo_probe_transport_error";
/** Fault-class name for a transport failure discovered by the POST-submit probe — see the B4 doc. Deliberately excluded from `VENMO_RETRYABLE_PATTERN`. */
export const VENMO_POST_SUBMIT_PROBE_TRANSPORT_ERROR =
	"venmo_post_submit_probe_transport_error";
/** Fault-class name for {@link ensureVenmoOrigin} failing to land the page on the venmo.com origin — see that function's doc (production run_1787101857760). */
export const VENMO_ORIGIN_NAVIGATION_FAILED = "venmo_origin_navigation_failed";
/**
 * Fault-class name for the password screen never arriving after a successful
 * identifier submit on Venmo's two-step sign-in — see {@link fillVenmoPassword}.
 *
 * Deliberately a distinct, named, NON-retryable-by-omission class rather than
 * a fall-through: the identifier has been sent to Venmo at this point, so a
 * blind retry re-enters `ensureVenmoSession` and re-submits it. It is also
 * distinct from the OTP vocabulary on purpose — a missing password field is
 * not evidence Venmo asked for a code, and treating it as one is exactly the
 * fabricated-prompt defect class this file's OTP path already guards against.
 *
 * Declared here rather than beside its sibling sign-in constants below because
 * {@link VENMO_DECLARED_REASON_TOKENS} is built eagerly at module load and
 * would read it from the temporal dead zone otherwise.
 */
export const VENMO_PASSWORD_SCREEN_TIMEOUT = "venmo_password_screen_timeout";
/**
 * Fault-class name for a login that never settled while the page still shows
 * the password step with an EMPTY password field — see
 * {@link loginWithSavedCredentials}. Venmo loads reCAPTCHA v3 on healthy
 * sign-ins too, so "the script is present" must not outrank "the page shows
 * the password was not kept" (live run, 2026-10-21). Not retryable by
 * omission from `VENMO_RETRYABLE_PATTERN`: Log in was clicked, so a password
 * may have gone out (B4).
 */
export const VENMO_PASSWORD_FIELD_EMPTY_AFTER_SUBMIT =
	"venmo_password_field_empty_after_submit";
/** The filled password screen stayed in place after one submit; no authentication outcome was observed. */
export const VENMO_PASSWORD_SUBMIT_STALLED = "venmo_password_submit_stalled";
/** The SMS offer rendered, but its Remember this device control was not usable. */
export const VENMO_SMS_OFFER_CHECKBOX_UNAVAILABLE =
	"venmo_sms_offer_checkbox_unavailable";
/** The SMS offer rendered, but its Send code control was not usable. */
export const VENMO_SMS_OFFER_SEND_CODE_UNAVAILABLE =
	"venmo_sms_offer_send_code_unavailable";
/** Venmo accepted Send code but did not render a usable OTP input within the bound. */
export const VENMO_SMS_OFFER_CODE_INPUT_TIMEOUT =
	"venmo_sms_offer_code_input_timeout";
/** A second challenge appeared after a saved-credential replay; the first owner handoff cannot complete it. */
export const VENMO_LOGIN_CHALLENGE_DURING_REPLAY =
	"venmo_login_challenge_during_replay";

/**
 * This connector's classifying fault-class names — single source of truth,
 * built from the same constants every throw site below uses, so it cannot
 * drift from the vocabulary it names. Every one of these is >=24 chars and
 * therefore invisible to an owner today: `runtime/connector-gap-bounding.ts`'s
 * `boundConnectorErrorMessage` redacts any bare token this long
 * (`stderr-redact.ts`'s `LONG_OPAQUE_RE`, an entropy heuristic for
 * unlabelled API keys) with no notion that a categorical, PII-free reason
 * code is not the kind of secret that rule exists to catch — the same
 * defect class production hit for HEB (`heb_session_failed: [REDACTED]`,
 * see `runtime/stderr-redact.ts`'s `declaredReasonTokens` doc) and, on
 * 2026-08-18, for Venmo's own first live run (`run_1787101857760`:
 * `venmo_session_failed: [REDACTED]: Failed to fetch` — the eaten token was
 * exactly `VENMO_PROBE_TRANSPORT_ERROR`). Consumed by
 * `runtime/declared-reason-tokens.ts` on the RS side so these survive that
 * redaction pass without a hand-copied, driftable string list on the other
 * side of the process boundary.
 */
export const VENMO_DECLARED_REASON_TOKENS: ReadonlySet<string> = new Set([
	VENMO_PROBE_TRANSPORT_ERROR,
	VENMO_POST_SUBMIT_PROBE_TRANSPORT_ERROR,
	VENMO_ORIGIN_NAVIGATION_FAILED,
	VENMO_PASSWORD_SCREEN_TIMEOUT,
	VENMO_PASSWORD_FIELD_EMPTY_AFTER_SUBMIT,
	VENMO_PASSWORD_SUBMIT_STALLED,
	VENMO_SMS_OFFER_CHECKBOX_UNAVAILABLE,
	VENMO_SMS_OFFER_SEND_CODE_UNAVAILABLE,
	VENMO_SMS_OFFER_CODE_INPUT_TIMEOUT,
	VENMO_LOGIN_CHALLENGE_DURING_REPLAY,
]);

const HOME_URL = "https://venmo.com/";
/**
 * A venmo.com document that Venmo serves without redirecting. A signed-in
 * request for {@link HOME_URL} is redirected to `account.venmo.com` every
 * time (prod run_9f4c54fd, 2026-10-20), so a retry of HOME_URL cannot reach
 * the CORS-granted origin. Loading this file leaves the page on
 * `https://venmo.com`, and the credentialed `api.venmo.com` fetch then
 * returns 200 (checked live on the same signed-in browser).
 */
const ORIGIN_ANCHOR_URL = "https://venmo.com/robots.txt";
const LOGIN_URL = "https://venmo.com/login";
/**
 * The probe hits the SAME endpoint `collect()` does — `api.venmo.com/v1/account`
 * (`connectors/venmo/parsers.ts`'s `API_BASE`), the one that actually returns
 * the `data.user.id` JSON this function parses.
 *
 * It used to point at `https://venmo.com/account`, which is not that endpoint
 * and never returned JSON at all. That URL is Venmo's own web app route, and
 * as of 2026-08-18 it answers a redirect chain that terminates on plain HTTP:
 *
 *   https://venmo.com/account          -> 302 https://account.venmo.com/account
 *   https://account.venmo.com/account  -> 307 http://account.venmo.com:8080/
 *
 * A `fetch` issued from the HTTPS `venmo.com` page follows those redirects and
 * is then blocked by the browser's mixed-content rule on the final http:// hop.
 * A blocked redirect surfaces to page JS as exactly `TypeError: Failed to
 * fetch` — indistinguishable, from inside the callback, from a network
 * failure. That is production `run_1787108832272`'s
 * `venmo_probe_transport_error: Failed to fetch`, on a host where
 * `https://venmo.com/` itself was reachable and returning 200.
 *
 * The origin guard below is still required and still correct: `api.venmo.com`
 * grants a credentialed cross-origin fetch only to `Access-Control-Allow-Origin:
 * https://venmo.com`. The previous URL made that guard look like the whole
 * story, because a same-origin `venmo.com` URL needs no CORS grant at all —
 * so the guard could never have fixed a fault the URL itself was causing.
 */
export const ACCOUNT_PROBE_URL = "https://api.venmo.com/v1/account";
/**
 * The ONE origin a credentialed page-context fetch may run from. Not a
 * stylistic preference: `api.venmo.com` answers a `credentials:"include"`
 * cross-origin fetch with `Access-Control-Allow-Origin: https://venmo.com`,
 * and the CORS spec forbids the wildcard form entirely once credentials are
 * involved — the header must echo one exact origin. So `id.venmo.com` and
 * `account.venmo.com` are real Venmo hosts that still cannot issue this
 * fetch. This value is the fetch PRECONDITION, not the trust boundary; see
 * {@link VENMO_FAMILY_HOSTS} for the latter.
 */
const VENMO_ORIGIN = "https://venmo.com";

/**
 * Venmo's real first-party host family — the hosts a correct, non-hostile
 * sign-in flow legitimately parks the page on before {@link ensureVenmoOrigin}
 * navigates back to {@link VENMO_ORIGIN}.
 *
 * Each entry is load-bearing, verified against live behavior 2026-08-18:
 *   - `venmo.com`         the canonical app origin and the only CORS-granted one.
 *   - `www.venmo.com`     the marketing/apex alias venmo.com itself redirects between.
 *   - `id.venmo.com`      where sign-in actually happens (`id.venmo.com/signin?...`).
 *   - `account.venmo.com` where a signed-in `venmo.com/account` request lands
 *                         (302 -> account.venmo.com, per ACCOUNT_PROBE_URL's doc).
 *   - `api.venmo.com`     the JSON API `collect()` and the probe both read.
 *
 * An EXACT host set, deliberately not a suffix test. `"evil-venmo.com"` and
 * `"notvenmo.com"` both satisfy `endsWith("venmo.com")`, so a suffix match
 * would hand an attacker-controlled page the same "this is Venmo, carry on"
 * verdict as the real thing. Membership is `Set.has(hostname)` — the same
 * shape `streaming-target-registration.ts`'s `ALLOWED_CDP_TARGET_HOSTS` uses
 * for the same reason.
 */
const VENMO_FAMILY_HOSTS: ReadonlySet<string> = new Set([
	"account.venmo.com",
	"api.venmo.com",
	"id.venmo.com",
	"venmo.com",
	"www.venmo.com",
]);

/**
 * Whether `url` is a page on Venmo's own https host family.
 *
 * HTTPS is required, not incidental: `venmo.com`'s own redirect chain
 * terminates on `http://account.venmo.com:8080/` (see {@link ACCOUNT_PROBE_URL}),
 * and a plain-http Venmo page is both a downgraded origin and one whose
 * credentialed fetch the browser's mixed-content rule blocks anyway. Treating
 * it as "close enough to Venmo" would re-admit exactly the fault that
 * production `run_1787108832272` recorded.
 */
export function isVenmoFamilyUrl(url: string): boolean {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		// `about:blank` and any other unparseable/opaque page land here.
		return false;
	}
	if (parsed.protocol !== "https:") {
		return false;
	}
	return VENMO_FAMILY_HOSTS.has(parsed.hostname);
}

/** The host Venmo actually serves sign-in, captcha, and OTP from. */
const VENMO_IDENTITY_HOST = "id.venmo.com";

/**
 * Whether `url` is a page the owner can complete sign-in ON, right now.
 *
 * Strictly narrower than {@link isVenmoFamilyUrl}: this asks "is there a live
 * sign-in flow on this page worth preserving", not "is this Venmo". The
 * distinction is load-bearing for {@link waitForManualLogin}, which must
 * navigate a page that CANNOT be signed in from (`about:blank` on a fresh
 * run, or the logged-out `venmo.com/` the pre-handoff probe leaves behind)
 * while leaving a live `id.venmo.com` screen — the captcha or OTP the owner
 * was just asked to solve — exactly as it stands.
 */
export function isVenmoSignInUrl(url: string): boolean {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}
	return (
		parsed.protocol === "https:" && parsed.hostname === VENMO_IDENTITY_HOST
	);
}
/**
 * Venmo's identifier field, across both sign-in generations.
 *
 * `input[name="login_email"]` is the CURRENT one and the reason this connector
 * had collected zero records ever. Read live over CDP during production
 * `run_1787164654406`: `https://id.venmo.com/signin?...` renders exactly two
 * enabled, visible inputs — `{type: email, name: "login_email"}` and an unnamed
 * `{type: password}` — under the copy "Log in" / "Enter email, mobile, or
 * username" / "Next". None of the three prior candidates
 * (`phoneEmailUsername`, `#username`, `[autocomplete="username"]`) match
 * `login_email`, so `loginWithSavedCredentials` found no identifier field,
 * concluded the sign-in form had not rendered, and handed off to the owner on
 * every run regardless of the saved credentials being present and correct.
 *
 * The older candidates are KEPT, not replaced: they cost one selector-union
 * branch each, and Venmo demonstrably serves more than one sign-in generation
 * (this is the second shape this file has had to learn). A union that still
 * matches the previous shape degrades to the old behavior rather than to a
 * handoff if Venmo rolls back or A/B-splits.
 */
const USERNAME_SELECTOR =
	'input[name="login_email"], input[name="phoneEmailUsername"], input#username, input[autocomplete="username"]';
const PASSWORD_SELECTOR =
	'input[name="password"], input#password, input[type="password"]';
/**
 * The step-one ("Next") control on Venmo's two-step sign-in.
 *
 * Venmo now splits sign-in across two screens: identifier -> `Next` ->
 * password. The live page carries a submit button with id `btnNext`, whose
 * accessible name ("Next") {@link SUBMIT_BUTTON_NAME_RE} already matches — so
 * this id is a FALLBACK for the case where the accessible name is absent,
 * localized, or rendered as an icon, not the primary path. See
 * {@link clickVenmoLoginSubmit}.
 */
const STEP_ONE_SUBMIT_SELECTOR = "#btnNext";
/**
 * How long to wait for the password screen after submitting the identifier.
 *
 * A real bound, not a sleep: the prior code slept a fixed 1500ms and then
 * looked once, so a slower-than-1.5s second screen was misread as "no password
 * field" and a faster one wasted the remainder. This is the ceiling on a wait
 * that resolves as soon as the field is actually visible.
 */
const PASSWORD_SCREEN_TIMEOUT_MS = 15_000;
/**
 * Copy/markup that means a human-verification challenge is blocking the flow.
 *
 * Venmo's own sign-in page embeds a reCAPTCHA iframe from `paypalobjects.com`
 * (confirmed live, `run_1787164654406`). Solving it is explicitly NOT a goal:
 * when one blocks progress the connector hands the page to the owner via the
 * existing `manual_action` path with `reason: "captcha"`, the same shape
 * reddit/amazon/chatgpt use. The alternative failure modes are the two this
 * must never produce — a silent failure, or a spin.
 */
const CAPTCHA_FRAME_SELECTOR =
	'iframe[src*="recaptcha"], iframe[src*="paypalobjects.com"], iframe[title*="recaptcha" i], div.g-recaptcha';
const OTP_SELECTOR =
	'input[name="otp"], input[name="code"], input[autocomplete="one-time-code"], input[name="smsCode"]';
/**
 * The screen Venmo renders before it has sent an SMS. This is deliberately
 * distinct from {@link OTP_SELECTOR}: the captured offer has no code input.
 *
 * Retained production capture 2026-08-27T03-23-25-318Z:
 * - `.listHeader`: "To verify it’s you, we’ll text you a code"
 * - `.venmoRemeberMeDevice input[type="checkbox"]`
 * - `button[data-testid="button-next"][name="Send code"][type="submit"]`
 */
const SMS_OFFER_TEXT_RE = /to verify it.?s you, we.?ll text you a code/i;
const SMS_OFFER_REMEMBER_DEVICE_SELECTOR =
	'.venmoRemeberMeDevice input[type="checkbox"]';
const SMS_OFFER_SEND_CODE_SELECTOR =
	'button[data-testid="button-next"][name="Send code"][type="submit"]';
const SMS_OFFER_CODE_INPUT_TIMEOUT_MS = 15_000;
const SUBMIT_BUTTON_NAME_RE = /^(log in|sign in|continue|next)$/i;
/**
 * Copy that ACCOMPANIES a code-entry screen. Necessary but never sufficient:
 * "we sent"/"we texted" is ordinary Venmo prose that also appears on device-
 * approval screens and notification banners, none of which can accept a code.
 * See {@link hasUsableVenmoOtpInput}.
 */
const OTP_PROMPT_TEXT_RE =
	/verification code|enter the code|we (?:sent|texted)|2-step|two-factor/i;
/**
 * A split per-digit layout has one input per digit. Venmo's current web
 * sign-in renders a single 6-digit field, but the bound keeps a redesign to a
 * boxed layout classifiable instead of silently unrecognized. Anything larger
 * is a page full of inputs, not a code entry.
 */
const MAX_SPLIT_CODE_DIGITS = 10;
const MANUAL_LOGIN_WITHOUT_CREDENTIALS_MESSAGE =
	"No optional Venmo sign-in details were provided. Sign in to Venmo in the secure browser, then respond success.";

/**
 * Anything the owner could actually act on during a handoff: the sign-in form
 * itself, a code box, or a rendered human-verification challenge.
 *
 * Deliberately a UNION rather than the sign-in form alone. The handoff exists
 * precisely for the screens this connector could not drive, so waiting only for
 * `USERNAME_SELECTOR`/`PASSWORD_SELECTOR` would time out on the captcha and OTP
 * handoffs — the two cases most likely to need a human — and hand over an
 * unpainted page anyway.
 */
const ACTIONABLE_HANDOFF_SELECTOR = `${USERNAME_SELECTOR}, ${PASSWORD_SELECTOR}, ${OTP_SELECTOR}, ${CAPTCHA_FRAME_SELECTOR}`;

/**
 * Appended to a handoff message when the page never painted anything the owner
 * could act on. Names the state and the one action that recovers it, instead of
 * leaving them to guess at an empty card.
 */
const HANDOFF_BLANK_SURFACE_SUFFIX =
	"(Venmo's sign-in screen has not finished loading — if the browser shows an empty card, reload the page to bring the form back.)";

/**
 * How long to wait for a handoff page to paint something actionable.
 *
 * Bounds a wait that resolves the instant the page is usable; it is not a
 * sleep. Sized well under the 1800s handoff window so a page that never paints
 * still reaches the owner (with an honest message) rather than silently
 * consuming their whole window.
 */
const HANDOFF_PAINT_TIMEOUT_MS = 15_000;

/**
 * How long to wait for the submitted login to reach an OBSERVABLE outcome
 * before calling it incomplete. Not a poll-and-hope: the wait keys on Venmo's
 * own account API answering `live` (or on a verification step rendering), and
 * expiring is reported as "the login did not complete", never as a credential
 * rejection. See {@link pollForLiveSessionAfterSubmit}.
 */
const POST_SUBMIT_SETTLE_TIMEOUT_MS = 30_000;

/** Gap between post-submit liveness polls. */
const POST_SUBMIT_POLL_INTERVAL_MS = 1000;

const LOGIN_LOCATOR_PROBES: LocatorProbe[] = [
	{
		id: "username",
		kind: "css",
		selector: USERNAME_SELECTOR,
		description:
			"Venmo username/phone/email field candidates used by the connector.",
	},
	{
		id: "password",
		kind: "css",
		selector: PASSWORD_SELECTOR,
		description: "Venmo password field candidates used by the connector.",
	},
	{
		id: "submit-role",
		kind: "role",
		role: "button",
		namePattern: SUBMIT_BUTTON_NAME_RE.source,
		nameFlags: "i",
		description: "Semantic log in/continue/next button candidate.",
	},
	{
		id: "otp",
		kind: "css",
		selector: OTP_SELECTOR,
		description:
			"OTP candidates; hidden fields must not trigger an OTP interaction.",
	},
	{
		id: "step-one-submit",
		kind: "css",
		selector: STEP_ONE_SUBMIT_SELECTOR,
		description:
			"Venmo's two-step identifier ('Next') control; absence means a one-screen or unrecognized form.",
	},
	{
		id: "captcha",
		kind: "css",
		selector: CAPTCHA_FRAME_SELECTOR,
		description:
			"Human-verification frames; presence explains a stalled password step but never blocks a healthy one.",
	},
];

/**
 * Ensure `page` is on the `venmo.com` origin before a credentialed
 * page-context fetch: `api.venmo.com`'s CORS allowlist grants
 * `credentials:"include"` only to `Access-Control-Allow-Origin:
 * https://venmo.com` (confirmed live 2026-08-10, /tmp/review-venmo-
 * browser-redesign-0810.md §1). `about:blank` has an opaque origin and
 * hard-fails the same fetch with `TypeError: Failed to fetch` — not a
 * session signal, a transport precondition. Every sibling browser
 * connector navigates before its first credentialed fetch
 * (reddit.ts:100, amazon.ts:90); this was the one that didn't.
 *
 * Production `run_1787101857760` (2026-08-18, the owner's first-ever Venmo
 * run — a brand-new persistent profile, so `page.url()` starts on
 * `about:blank`): the pre-submit probe threw
 * `venmo_probe_transport_error: Failed to fetch`. The prior version of this
 * function swallowed a failed `page.goto` with `.catch(() => undefined)` and
 * returned regardless of whether the navigation actually landed on
 * `venmo.com` — so a transient failure of THIS `goto` (not the eventual
 * fetch) silently left the page on its opaque `about:blank` origin, and the
 * caller's credentialed fetch then failed for a reason this function was
 * supposed to have already ruled out. Every DOM-probing sibling connector
 * (chase.ts's `probeSession`, reddit.ts's credential-less `isSessionLive`)
 * has the same swallowed `.catch`, but degrades gracefully: a `waitFor`/
 * `count` against an unnavigated page just times out to "not logged in".
 * Venmo's probe is `fetch`-based, so the same swallowed failure surfaces as
 * an opaque transport throw instead of a clean liveness signal — verifying
 * the navigation actually landed is the fix that closes that gap for a
 * fetch-based probe specifically.
 *
 * This function checks TWO different facts, and conflating them is what broke
 * production `run_1787151856448`:
 *
 *   1. PRECONDITION — the page must END on `https://venmo.com`, because that
 *      is the single origin `api.venmo.com` grants a credentialed fetch to
 *      (see {@link VENMO_ORIGIN}). Nothing weaker satisfies CORS.
 *   2. TRUST — landing on another of Venmo's OWN hosts
 *      ({@link VENMO_FAMILY_HOSTS}) is normal, expected behavior after a real
 *      sign-in; landing off that family entirely is not.
 *
 * The first version tested only (1) and treated any miss as fatal, so an owner
 * who genuinely signed in at `id.venmo.com` — the correct flow — had the run
 * terminalled by the guard meant to protect it. A guard that fires on correct
 * behavior teaches operators to ignore it, so the family case now re-navigates
 * instead of throwing, while a landing outside the family still fails loudly.
 */
export async function ensureVenmoOrigin(page: Page): Promise<void> {
	let currentOrigin: string | null = null;
	try {
		currentOrigin = new URL(page.url()).origin;
	} catch {
		currentOrigin = null;
	}
	if (currentOrigin === VENMO_ORIGIN) {
		return;
	}
	await page
		.goto(HOME_URL, { waitUntil: "domcontentloaded", timeout: 30_000 })
		.catch((): undefined => undefined);
	const landedUrl = page.url();
	let landedOrigin: string | null = null;
	try {
		landedOrigin = new URL(landedUrl).origin;
	} catch {
		landedOrigin = null;
	}
	// A landing anywhere in Venmo's own host family is CORRECT behavior, not a
	// fault. Production `run_1787151856448` (connection
	// cin_94f4a295dda3f17d0f307a33), captured via PDPP_BROWSER_SURFACE_DIAGNOSTICS:
	//   interaction_start    -> https://id.venmo.com/signin
	//   interaction_response -> https://account.venmo.com/   (status: success)
	// The owner completed a real sign-in and this guard terminalled the run on
	// the SUCCESS page.
	//
	// `venmo.com` is still the only origin the credentialed `api.venmo.com`
	// fetch can run from (CORS forbids a wildcard once credentials are sent), so
	// a family host is not "good enough" to return on — it is grounds to
	// navigate once more rather than to fail. Bounded to exactly one extra
	// attempt: no loop, and a non-family landing gets no retry at all.
	//
	// Honest limit: if Venmo ever 302s a signed-in `venmo.com/` request to
	// `account.venmo.com` DETERMINISTICALLY, this retry cannot converge and the
	// run fails with the named error. That is the correct failure — it is a real
	// inability to satisfy the fetch precondition, reported as such, rather than
	// a silent proceed into an opaque `TypeError: Failed to fetch`. The probe
	// that follows is the actual evidence of session liveness; this guard only
	// guarantees that probe runs from an origin where a negative result MEANS
	// something.
	if (landedOrigin !== VENMO_ORIGIN && isVenmoFamilyUrl(landedUrl)) {
		await page
			.goto(ORIGIN_ANCHOR_URL, {
				waitUntil: "domcontentloaded",
				timeout: 30_000,
			})
			.catch((): undefined => undefined);
		try {
			landedOrigin = new URL(page.url()).origin;
		} catch {
			landedOrigin = null;
		}
	}
	if (landedOrigin !== VENMO_ORIGIN) {
		// Named distinctly from `venmo_probe_transport_error`/`venmo_transport_error`
		// (the callers' own catch-and-wrap throws) so this fault's cause is legible
		// on its own — "navigation to venmo.com did not land" rather than a bare
		// "Failed to fetch" with no indication the origin was never established.
		// Still retryable: this is the same class of transient-navigation fault
		// VENMO_RETRYABLE_PATTERN already treats as safe to retry pre-submit, and
		// both callers wrap this in their own try/catch that classifies it via
		// that pattern the same way as any other transport error.
		// `landedOrigin` is an ORIGIN (scheme+host+port), never a full URL — no
		// path, query, or fragment, so no session token or account identifier can
		// ride along into `connector_error_json`. A non-Venmo origin is reported
		// as an opaque class rather than echoed: if a hostile redirect landed us
		// somewhere, its hostname is attacker-chosen text and this message is
		// owner-visible.
		const landedDescription = describeLandedOrigin(landedOrigin, page.url());
		throw new Error(
			`${VENMO_ORIGIN_NAVIGATION_FAILED}: could not establish the venmo.com origin (landed on ${landedDescription})`,
		);
	}
}

/**
 * How a failed landing is described in the owner-visible error text.
 *
 * A Venmo-family origin is named outright — that is the diagnostically useful
 * case ("we ended on id.venmo.com and could not get back"). Anything else is
 * reported as an opaque class: an origin we did not expect may be
 * attacker-chosen text, and this string lands in `connector_error_json`.
 * Origins carry no path/query/fragment, so nothing token-shaped rides along
 * either way.
 */
function describeLandedOrigin(
	landedOrigin: string | null,
	landedUrl: string,
): string {
	if (landedOrigin === null) {
		return "unknown";
	}
	return isVenmoFamilyUrl(landedUrl) ? landedOrigin : "a non-venmo.com origin";
}

const noopCheckpoint: SessionCheckpointFn = () => Promise.resolve();

interface EnsureVenmoSessionArgs {
	/**
	 * Runtime's `assist`/`completeAssistance` hooks (see `BaseCollectContext`
	 * in `connector-runtime.ts`). Threaded through for signature parity with
	 * every other connector's manual-login handoff (see `reddit.ts`,
	 * `usaa.ts`, `chase.ts`), but NOT wired to a self-resolving
	 * `isProbeSuccessful` here: Venmo's only liveness probe
	 * (`probeVenmoAccount`) requires navigating to `venmo.com` for CORS
	 * (`ensureVenmoOrigin`), and every manual handoff in this file
	 * deliberately keeps the page on `id.venmo.com` mid-challenge/OTP so the
	 * owner's in-progress screen is not destroyed (see `waitForManualLogin`'s
	 * doc and the production incidents it cites — `run_1787319714987`,
	 * `run_1787537596833`, `run_1787880916346`). A self-poll loop calling that
	 * probe would navigate the owner off their own captcha/OTP screen on every
	 * poll tick — the exact defect class those fixes closed. Passing `assist`
	 * without `isProbeSuccessful` is a documented no-op in
	 * `manualBrowserLogin` (both are required together), so this keeps
	 * click-first behavior unchanged until a navigation-free liveness signal
	 * exists for Venmo.
	 */
	assist?: (req: AssistanceRequest) => Promise<string>;
	capture?: CaptureSession | null;
	checkpoint?: SessionCheckpointFn;
	/** Paired with `assist` — see `ManualBrowserLoginArgs.completeAssistance`. */
	completeAssistance?: (
		assistanceRequestId: string,
		status: AssistanceCompletionStatus,
		extra?: { message?: string },
	) => Promise<void>;
	credentials?: Readonly<Record<string, string>>;
	onCredentialSubmit?: () => void;
	page: Page;
	/**
	 * Bound on the wait for Venmo's second (password) sign-in screen; defaults
	 * to {@link PASSWORD_SCREEN_TIMEOUT_MS}. Exposed so a test can assert the
	 * bound is real without sitting through the production one — the same seam
	 * `probeVenmoAccount`'s `evaluateTimeoutMs` already provides.
	 */
	passwordScreenTimeoutMs?: number;
	/**
	 * Overrides how long the post-submit wait polls for the session to go live,
	 * defaulting to {@link POST_SUBMIT_SETTLE_TIMEOUT_MS}. Exposed for the same
	 * reason as `passwordScreenTimeoutMs`: a test must be able to prove the
	 * bound expires — and that expiry is reported as an incomplete login rather
	 * than a rejected credential — without sitting through the production wait.
	 */
	postSubmitSettleTimeoutMs?: number;
	/**
	 * Emits a `run.progress_reported` spine event. Optional so tests that don't
	 * care about the timeline can omit it; production always supplies it (see
	 * `connectors/venmo/index.ts`'s `ensureSession`).
	 */
	progress?: (message: string, extra?: ProgressExtra) => Promise<void>;
	sendInteraction: (req: InteractionRequest) => Promise<InteractionResponse>;
}

const noopProgress = (): Promise<void> => Promise.resolve();

export interface VenmoAccountProbeResult {
	live: boolean;
	ownerId: string | null;
}

/**
 * Which side of an automated credential submission a probe runs on — see
 * {@link probeVenmoAccount}'s "B4" doc for why this determines the thrown
 * error's NAME (and therefore its retryability), not just its message.
 */
export type VenmoProbePhase = "post_submit" | "pre_submit";

/**
 * Returned by the sign-in helpers to mean "the page was handed to the owner
 * (or an automated replay ran on their behalf) and that interaction is over —
 * stop automating this flow". It deliberately carries NO liveness payload:
 * every path that returns it has stopped probing the page once the owner's
 * response (or a replay triggered by it) landed, so there is nothing truthful
 * left to report here. Liveness is proven one layer later, by the collection
 * step that already re-establishes the venmo.com origin and fetches
 * `/account` for its own purposes (see {@link waitForManualLogin}'s doc).
 *
 * This exists as its own type rather than reusing `VenmoAccountProbeResult`
 * because a `{ live: true }` returned from a path that never checked would be
 * a lie the type system would help spread.
 */
const OWNER_HANDOFF_COMPLETE = Symbol("venmo_owner_handoff_complete");
type OwnerHandoffComplete = typeof OWNER_HANDOFF_COMPLETE;

/**
 * Page-context probe: fetch `/account` under the real session cookie
 * (`credentials: "include"`, no Authorization header, no device-id, no
 * spoofed User-Agent). A 2xx body carrying `data.user.id` proves the
 * session is live and gives the owner id for free — the same call
 * `fetchProfile`/`collectProfile` will make once collection starts.
 *
 * Navigates to `venmo.com` first when not already there: the page starts
 * on `about:blank` (opaque origin) on a fresh run, and `api.venmo.com`'s
 * CORS allowlist only grants a credentialed fetch from `https://venmo.com`
 * — see {@link ensureVenmoOrigin}. A probe that skipped this would read
 * every live session as dead and never actually test session state.
 *
 * `phase` (default `"pre_submit"`) governs the NAME of a transport-fault
 * throw, not just its text — see the "B4" note above `throw` below.
 */
export async function probeVenmoAccount(
	page: Page,
	phase: VenmoProbePhase = "pre_submit",
	{
		evaluateTimeoutMs = PROBE_EVALUATE_TIMEOUT_MS,
	}: { readonly evaluateTimeoutMs?: number } = {},
): Promise<VenmoAccountProbeResult> {
	let outcome:
		| { kind: "dead" }
		| { kind: "live"; ownerId: string }
		| { kind: "transport_error"; message: string };
	try {
		// Folded into the same try/catch as the fetch below: a failed navigation
		// (ensureVenmoOrigin now throws rather than silently proceeding — see its
		// doc) must be classified through the SAME phase-aware transport-error
		// path as a fetch failure, not escape unwrapped and skip the B4
		// post-submit non-retry invariant this function exists to enforce.
		await ensureVenmoOrigin(page);
		// Bounded on both layers, for the same reasons as reddit.ts's
		// `isSessionLive`: the in-page `fetch` has no default timeout (an
		// accepted-but-unanswered connection hangs the callback forever, and the
		// `catch` cannot see a hang), and `page.evaluate` has no default timeout
		// either (a wedged page context never runs the callback at all, so the
		// inner abort has nothing to abort).
		const evaluated = await withDeadline(
			page.evaluate(
				async ({ fetchTimeoutMs, url }) => {
					try {
						const res = await fetch(url, {
							credentials: "include",
							headers: { accept: "application/json" },
							signal: AbortSignal.timeout(fetchTimeoutMs),
						});
						if (res.status < 200 || res.status >= 300) {
							return { kind: "dead" as const };
						}
						const body = (await res.json().catch(() => null)) as {
							data?: { user?: { id?: string } };
						} | null;
						const ownerId = body?.data?.user?.id ?? null;
						return ownerId
							? { kind: "live" as const, ownerId }
							: { kind: "dead" as const };
					} catch (err) {
						return {
							kind: "transport_error" as const,
							message: err instanceof Error ? err.message : String(err),
						};
					}
				},
				{ fetchTimeoutMs: PROBE_FETCH_TIMEOUT_MS, url: ACCOUNT_PROBE_URL },
			),
			evaluateTimeoutMs,
		);
		// A page context that never answers is a transport fault, not a dead
		// session — and it stays phase-aware, so a post-submit hang still gets
		// the non-retryable name (B4) rather than silently retrying a password.
		outcome =
			evaluated === DEADLINE_TIMEOUT
				? {
						kind: "transport_error",
						message: `probe did not return within ${evaluateTimeoutMs}ms`,
					}
				: evaluated;
	} catch (err) {
		// Either `ensureVenmoOrigin` threw (navigation never landed on venmo.com)
		// or `page.evaluate` itself rejected — the execution context was
		// destroyed (navigation raced the probe) or the page/browser crashed.
		// Same "could not run at all" classification as a fetch throwing inside
		// the callback: a transport fault, not proof the session is dead.
		outcome = {
			kind: "transport_error",
			message: err instanceof Error ? err.message : String(err),
		};
	}
	if (outcome.kind === "transport_error") {
		const detail = redactTransportDetail(outcome.message).slice(
			0,
			PROBE_TRANSPORT_DETAIL_MAX,
		);
		// B4: a transport blip has NO cost to retry before a password was ever
		// typed (`pre_submit` — nothing has been sent to Venmo yet), but the SAME
		// fault immediately after `loginWithSavedCredentials` submits the saved
		// password (`post_submit` — this probe is verifying that submission's
		// outcome) is a different risk entirely: this repo's own
		// `venmo_.*transport_error` wildcard classified BOTH names as retryable,
		// so a transient network blip landing on the post-submit probe alone
		// (session establishment already succeeded) would terminal the run
		// retryable, and a runtime-level retry re-enters ensureVenmoSession from
		// scratch — re-submitting the SAME saved password against Venmo's own
		// login form on every retry, with no run-scoped budget (unlike usaa's
		// sessionRepairAttempted) to stop it. Venmo's own anti-automation gate
		// (this file's header) makes repeated automated logins against one real
		// account exactly the kind of signal that risks a lockout. Naming this
		// throw distinctly (`venmo_post_submit_probe_transport_error`, deliberately
		// NOT matching connectors/venmo/index.ts's retryablePattern) makes the
		// runtime terminal this run permanently instead of retrying it — losing
		// one run's-worth of collection is the safe failure mode, not repeatedly
		// re-submitting a real password.
		const name =
			phase === "post_submit"
				? VENMO_POST_SUBMIT_PROBE_TRANSPORT_ERROR
				: VENMO_PROBE_TRANSPORT_ERROR;
		throw new Error(`${name}: ${detail}`);
	}
	return outcome.kind === "live"
		? { live: true, ownerId: outcome.ownerId }
		: { live: false, ownerId: null };
}

/**
 * Every OTP input this module recognizes, unnarrowed. Nothing acts on this
 * list directly: {@link usableVenmoOtpInputs} narrows it to the elements that
 * can accept a code, and the SMS-offer wait, classification and the fill all
 * read that narrowed list — so a page can never be classified off an input
 * the fill path would not use.
 */
function venmoOtpInputCandidates(page: Page): Locator {
	return page.locator(OTP_SELECTOR);
}

function isViableVenmoOtpDigitCount(codeCount: number): boolean {
	return (
		codeCount === 1 || (codeCount > 1 && codeCount <= MAX_SPLIT_CODE_DIGITS)
	);
}

/**
 * The OTP inputs that are actually usable right now — visible AND enabled —
 * in DOM order. `locatorIsVisible` answers only the first half: a disabled
 * field still reports itself visible, so a rendered-but-inert code box passed
 * the old check and reached the prompt. Presence, and even visibility, is not
 * evidence; usability is.
 */
async function usableVenmoOtpInputs(page: Page): Promise<Locator[]> {
	const candidates = venmoOtpInputCandidates(page);
	const count = await candidates.count().catch((): number => 0);
	const usable: Locator[] = [];
	for (let i = 0; i < count; i += 1) {
		const candidate = candidates.nth(i);
		const [visible, enabled] = await Promise.all([
			candidate.isVisible().catch((): boolean => false),
			candidate.isEnabled().catch((): boolean => false),
		]);
		if (visible && enabled) {
			usable.push(candidate);
		}
	}
	return usable;
}

/**
 * Whether this page can actually ACCEPT a code right now.
 *
 * This is the evidence that makes an OTP classification honest. Prompting the
 * owner commits them to fetching a secret out of band, and a fabricated prompt
 * on a payments account trains them to expect code demands Venmo never sent.
 * So the bar is a real, visible, enabled code input: one field, or the split
 * per-digit layout.
 */
async function hasUsableVenmoOtpInput(page: Page): Promise<boolean> {
	return isViableVenmoOtpDigitCount((await usableVenmoOtpInputs(page)).length);
}

/**
 * Wait for the submitted login to reach an OBSERVABLE outcome, then report
 * what it was.
 *
 * Deliberately NOT poll-then-assume. Three distinct outcomes:
 *   - a verification step rendered (an OTP screen or a visible CAPTCHA) ->
 *     hand it to the same paths the pre-poll check uses and return that
 *     handoff. Venmo can render the step after the login XHR answers, which
 *     is later than the single classification pass before this poll, so
 *     every tick re-checks;
 *   - the session went live -> return that probe, which is a real answer
 *     about the session rather than a read taken mid-request;
 *   - nothing settled within the bound -> return `settled: false`, so the
 *     caller can say "the login did not complete" instead of asserting the
 *     owner's credentials were rejected. A timeout is not a rejection.
 *
 * No probe runs while the page is still on the identity host
 * ({@link isVenmoSignInUrl}). The login XHR may still be pending there, and
 * the probe establishes its origin by navigating to `venmo.com` (see
 * {@link ensureVenmoOrigin}), which aborts that request and destroys the
 * sign-in this function is waiting for. `domcontentloaded` cannot stand in
 * for the wait: the identity document already satisfied it before submit.
 * Only Venmo's own navigation out of identity makes the probe safe.
 *
 * The bound exists because a wait that cannot end is the unbounded-await
 * defect this codebase has already paid for twice. The sleep is clamped to it
 * too, so the last tick cannot overrun the deadline.
 */
async function pollForLiveSessionAfterSubmit(
	args: ManualHandoff,
	settleTimeoutMs: number = POST_SUBMIT_SETTLE_TIMEOUT_MS,
): Promise<{
	handoff?: OwnerHandoffComplete;
	probe: VenmoAccountProbeResult | null;
	settled: boolean;
}> {
	const { page } = args;
	const deadline = Date.now() + settleTimeoutMs;
	let lastProbe: VenmoAccountProbeResult | null = null;
	while (Date.now() < deadline) {
		const handoff = await handleVenmoOtpIfPresent(args);
		if (handoff) {
			return { handoff, probe: null, settled: true };
		}
		if (await hasVenmoCaptcha(page)) {
			return {
				handoff: await requestManualLoginForChallenge({
					...args,
					reason: "captcha",
				}),
				probe: null,
				settled: true,
			};
		}
		if (!isVenmoSignInUrl(page.url())) {
			// The probe itself IS the definite signal — it asks Venmo's own API
			// whether this browser context is authenticated. A `live` answer is
			// observable completion; anything else means the outcome is not yet
			// known, so keep asking until it is or the bound expires.
			//
			// Keying on the probe rather than on button pixels is deliberate: the
			// spinner is a rendering detail that varies by page generation, while
			// "the API says we are signed in" is the property the caller actually
			// needs and the same one it already trusted for a single sample.
			const probe = await probeVenmoAccount(page, "post_submit");
			if (probe.live) {
				return { probe, settled: true };
			}
			// A transport fault is "could not ask", not "answered no" — retrying is
			// correct. A clean `dead` this early may still be mid-request, so it also
			// keeps polling; if it is a genuine rejection the answer stays `dead` and
			// the bound below reports honestly rather than guessing.
			lastProbe = probe;
		}
		await page.waitForTimeout(
			Math.min(
				POST_SUBMIT_POLL_INTERVAL_MS,
				Math.max(0, deadline - Date.now()),
			),
		);
	}
	// The bound expired with the session never going live. We do NOT know that
	// the credentials were rejected — we know only that no outcome arrived in
	// time, which is a different fact and must be reported as itself. The last
	// probe (null if Venmo never left the identity host) travels with it as
	// evidence, but `settled: false` is what decides the caller's wording.
	return { probe: lastProbe, settled: false };
}

/**
 * Wait for the input that makes a dispatched SMS code actionable. The offer is
 * not an OTP page yet: prompting before this wait would ask the owner for a
 * code that Venmo has not sent or cannot accept.
 *
 * Polls {@link hasUsableVenmoOtpInput}, the same visible, enabled selection
 * that classification and the fill use, rather than waiting on the first
 * selector match: that match can be a hidden or disabled duplicate that never
 * becomes usable while a usable sibling is already on the page.
 */
async function waitForVenmoSmsOfferCodeInput(page: Page): Promise<void> {
	const deadline = Date.now() + SMS_OFFER_CODE_INPUT_TIMEOUT_MS;
	while (Date.now() < deadline) {
		if (await hasUsableVenmoOtpInput(page)) {
			return;
		}
		await page.waitForTimeout(
			Math.min(
				POST_SUBMIT_POLL_INTERVAL_MS,
				Math.max(0, deadline - Date.now()),
			),
		);
	}
	throw new Error(
		`${VENMO_SMS_OFFER_CODE_INPUT_TIMEOUT}: Venmo did not render a usable code input within ${SMS_OFFER_CODE_INPUT_TIMEOUT_MS}ms after Send code`,
	);
}

/**
 * Dispatch Venmo's SMS only after preserving the device-trust choice. The
 * checkbox is idempotent: the retained capture was already checked, and a
 * blind click would undo the future unattended-login benefit we need.
 */
async function submitVenmoSmsOffer(page: Page): Promise<void> {
	const rememberDevice = page
		.locator(SMS_OFFER_REMEMBER_DEVICE_SELECTOR)
		.first();
	if (
		!(
			(await locatorIsVisible(rememberDevice)) &&
			(await rememberDevice.isEnabled().catch((): boolean => false))
		)
	) {
		throw new Error(
			`${VENMO_SMS_OFFER_CHECKBOX_UNAVAILABLE}: Remember this device is not usable`,
		);
	}
	const remembered = await rememberDevice.isChecked().catch((): null => null);
	if (remembered === null) {
		throw new Error(
			`${VENMO_SMS_OFFER_CHECKBOX_UNAVAILABLE}: could not read Remember this device`,
		);
	}
	if (!remembered) {
		await rememberDevice.click().catch((error: unknown): never => {
			throw new Error(
				`${VENMO_SMS_OFFER_CHECKBOX_UNAVAILABLE}: could not select Remember this device`,
				{
					cause: error,
				},
			);
		});
		if (!(await rememberDevice.isChecked().catch((): boolean => false))) {
			throw new Error(
				`${VENMO_SMS_OFFER_CHECKBOX_UNAVAILABLE}: Remember this device did not stay selected`,
			);
		}
	}

	const sendCode = page.locator(SMS_OFFER_SEND_CODE_SELECTOR).first();
	if (
		!(
			(await locatorIsVisible(sendCode)) &&
			(await sendCode.isEnabled().catch((): boolean => false))
		)
	) {
		throw new Error(
			`${VENMO_SMS_OFFER_SEND_CODE_UNAVAILABLE}: Send code is not usable`,
		);
	}
	await sendCode.click().catch((error: unknown): never => {
		throw new Error(
			`${VENMO_SMS_OFFER_SEND_CODE_UNAVAILABLE}: could not send the code`,
			{ cause: error },
		);
	});
	await waitForVenmoSmsOfferCodeInput(page);
}

/**
 * Click the sign-in form's submit control. Returns `false` when no control
 * could be found — the caller decides whether that is fatal.
 *
 * Candidate order is deliberate. The semantic role query comes first because
 * an accessible name is the most stable thing about a button; `extraSelectors`
 * (Venmo's `#btnNext` on the identifier screen) is tried before the generic
 * `button[type="submit"]` because on a page carrying more than one submit
 * control the generic selector's `.first()` is a coin flip, whereas the id is
 * exact.
 */
async function clickVenmoLoginSubmit(
	page: Page,
	extraSelectors: readonly string[] = [],
): Promise<boolean> {
	const semantic = page
		.getByRole("button", { name: SUBMIT_BUTTON_NAME_RE })
		.first();
	if (await locatorIsVisible(semantic)) {
		await semantic.click();
		return true;
	}
	for (const selector of [...extraSelectors, 'button[type="submit"]']) {
		const fallback = page.locator(selector).first();
		if (await locatorIsVisible(fallback)) {
			await fallback.click();
			return true;
		}
	}
	return false;
}

/**
 * Whether a human-verification challenge is currently rendered.
 *
 * Presence of the frame is the signal, and it is deliberately checked only
 * where a challenge would EXPLAIN a stall — never as a precondition for
 * proceeding. Venmo embeds reCAPTCHA on the sign-in page unconditionally
 * (`run_1787164654406`), including on flows that complete without ever
 * challenging the user, so treating a mere embed as "blocked" would hand every
 * healthy login to the owner. See {@link fillVenmoPassword}.
 */
async function hasVenmoCaptcha(page: Page): Promise<boolean> {
	return await locatorIsVisible(page.locator(CAPTCHA_FRAME_SELECTOR));
}

/**
 * Did this page load reCAPTCHA Enterprise **v3** — the invisible, scoring kind?
 *
 * Keys on the SCRIPT, never on visibility, because that is the whole point: v3
 * renders nothing. Presence alone is not proof the score blocked anything —
 * Venmo loads this on healthy sign-ins too — so callers must only ask once the
 * login has ALREADY failed to complete. It answers "here is the mechanism that
 * best explains this failure", not "a challenge is being shown".
 *
 * Matches the enterprise v3 asset paths observed live (`grcenterprise_v3.html`,
 * `recaptchav3.js`) rather than the bare word "recaptcha", which also matches
 * the v2 visible widget the sibling {@link hasVenmoCaptcha} already handles.
 */
async function pageLoadedInvisibleScoringChallenge(
	page: Page,
): Promise<boolean> {
	return await page
		.locator(
			'script[src*="recaptchav3"], iframe[src*="grcenterprise_v3"], script[src*="grcenterprise_v3"]',
		)
		.first()
		.count()
		.then((n: number): boolean => n > 0)
		.catch((): boolean => false);
}

/**
 * The password input the owner would actually type into: the first VISIBLE
 * match. An unfiltered `.first()` can resolve to a hidden or stale duplicate
 * left in the DOM while Venmo swaps screens.
 */
function visibleVenmoPasswordInput(page: Page): Locator {
	return page.locator(PASSWORD_SELECTOR).filter({ visible: true }).first();
}

/**
 * Wait for the password screen to actually render, bounded.
 *
 * Two conditions, in order, inside ONE `timeoutMs` budget: the step-one
 * control has gone (hidden or detached), and a visible password input is
 * present. The first condition is load-bearing. Venmo's step one already shows
 * an unnamed visible `input[type="password"]` (see {@link fillVenmoPassword}),
 * so "a password field is visible" is true BEFORE step two renders. Live run,
 * 2026-10-21, real account: this wait returned at once, the password went into
 * step one's box, and Venmo then rendered step two with a NEW, empty password
 * input. The connector clicked "Log in" on that empty field, Venmo's
 * "Required" validation blocked it, and no sign-in request was ever sent.
 *
 * `waitFor` resolves the instant its condition holds and rejects at the
 * deadline — the replacement for a fixed `waitForTimeout(1500)` that could
 * neither wait long enough for a slow screen nor return early from a fast one.
 * There is no polling loop here and therefore nothing that can spin.
 */
async function waitForVenmoPasswordScreen(
	page: Page,
	timeoutMs: number,
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	const stepOneGone = await page
		.locator(STEP_ONE_SUBMIT_SELECTOR)
		.first()
		.waitFor({ state: "hidden", timeout: timeoutMs })
		.then((): true => true)
		.catch((): false => false);
	if (!stepOneGone) {
		return false;
	}
	// Playwright reads `timeout: 0` as "no timeout", so the remainder is floored
	// at 1ms: an exhausted budget must expire, never wait forever.
	return await visibleVenmoPasswordInput(page)
		.waitFor({
			state: "visible",
			timeout: Math.max(1, deadline - Date.now()),
		})
		.then((): true => true)
		.catch((): false => false);
}

/**
 * Whether the visible password input holds exactly `password`. Compared
 * in-process; the value is never logged or returned.
 */
async function visibleVenmoPasswordHolds(
	page: Page,
	password: string,
): Promise<boolean> {
	const value = await visibleVenmoPasswordInput(page)
		.inputValue({ timeout: 1000 })
		.catch((): null => null);
	return value === password;
}

/**
 * Confirm, immediately before "Log in", that the visible password input holds
 * the password; if not, re-select the visible input and fill it ONCE more.
 *
 * Returns `false` when the field still does not hold the password. The caller
 * must then not submit: an empty submit is exactly the live 2026-10-21 failure
 * (see {@link waitForVenmoPasswordScreen}), and it was later misreported as an
 * invisible scoring challenge.
 */
async function confirmVenmoPasswordHeld(
	page: Page,
	password: string,
): Promise<boolean> {
	if (await visibleVenmoPasswordHolds(page, password)) {
		return true;
	}
	const refilled = await visibleVenmoPasswordInput(page)
		.fill(password, { timeout: 5000 })
		.then((): true => true)
		.catch((): false => false);
	return refilled && (await visibleVenmoPasswordHolds(page, password));
}

/**
 * Whether the page still shows the password step with an EMPTY visible
 * password field. A read failure (no visible field, a detached page) answers
 * `false`, so this can only add evidence, never invent it.
 */
async function venmoPasswordStepShowsEmptyField(page: Page): Promise<boolean> {
	const value = await visibleVenmoPasswordInput(page)
		.inputValue({ timeout: 1000 })
		.catch((): null => null);
	return value === "";
}

/**
 * Wait, bounded, for a handoff page to render something the owner can act on.
 *
 * Returns whether anything actionable painted. Never throws and never
 * navigates: a page that stays blank is still handed over (the owner can
 * reload or navigate themselves inside the secure browser), it is just handed
 * over with an honest message rather than a silent empty card.
 *
 * This exists because URL is a poor proxy for "ready". Venmo's sign-in is a
 * client-rendered SPA whose shell — logo, one input outline, two rounded
 * buttons — paints on the correct origin well before hydration fills it in,
 * so a URL check alone cannot tell a usable screen from a placeholder.
 */
async function waitForActionableHandoffSurface(
	page: Page,
	timeoutMs: number,
): Promise<boolean> {
	return await page
		.locator(ACTIONABLE_HANDOFF_SELECTOR)
		.first()
		.waitFor({ state: "attached", timeout: timeoutMs })
		.then((): true => true)
		.catch((): false => false);
}

async function captureLoginState(
	capture: CaptureSession | null | undefined,
	page: Page,
	label: string,
): Promise<void> {
	if (!capture) {
		return;
	}
	await capture.captureDom(page, label).catch((): undefined => undefined);
	await capture
		.captureLocatorProbe?.(page, label, LOGIN_LOCATOR_PROBES)
		.catch((): undefined => undefined);
}

/**
 * True while a replay is running, so no prompt site may ask the owner again.
 * Managed only by {@link withSuppressedManualPrompts}, which restores the
 * previous value — see that function for why the guard lives at the boundary
 * rather than at each individual handoff.
 */
let manualPromptSuppressed = false;

/**
 * Hand the page to the owner, navigating to the real sign-in page first so
 * the handoff shows a Venmo sign-in screen rather than `about:blank` — the
 * runtime creates a fresh run page, which may still be in its initial blank state.
 *
 * Deliberately does NOT probe after the owner responds. The probe it used to
 * run began with {@link ensureVenmoOrigin}, whose cross-origin `page.goto` is
 * a full network navigation — it destroyed the authenticated page state the
 * owner had just created, and could walk the session back through the wall
 * they had just cleared (production run_1787918248525: the owner completed
 * sign-in, then the run failed). `resumeFill`, when given, still runs — it
 * fills whatever the owner's completion made reachable, which is a distinct
 * concern from probing it — but nothing probes the result. Liveness is not
 * asserted here at all; it is established by the COLLECTION step, which
 * already navigates to the `venmo.com` origin itself
 * (`establishVenmoCollectOrigin`) and fetches `/account` — the exact same
 * evidence this probe used to gather, on the layer that owns it. A session
 * that is not actually live surfaces there as `venmo_session_expired`, which
 * is deliberately absent from `VENMO_RETRYABLE_PATTERN`: a named,
 * non-retryable, owner-facing failure, never a silent green.
 */
async function waitForManualLogin({
	assist,
	capture,
	completeAssistance,
	message,
	page,
	reason,
	resumeFill,
	sendInteraction,
}: Pick<
	EnsureVenmoSessionArgs,
	"assist" | "capture" | "completeAssistance" | "page" | "sendInteraction"
> & {
	readonly message: string;
	readonly reason?: "captcha";
	/**
	 * Runs once when the owner responds success. Whatever it fills or submits
	 * is not re-checked here — see this function's doc for why nothing probes
	 * after a handoff.
	 */
	readonly resumeFill?: () => Promise<void>;
}): Promise<OwnerHandoffComplete> {
	// Navigate ONLY when the page is not already somewhere the owner can sign in
	// from. The unconditional `goto` this replaces threw away real, load-bearing
	// page state at the exact moment the owner was asked to act on it: a rendered
	// captcha (the `reason: "captcha"` handoff navigates away from the very
	// challenge it is asking them to solve), Venmo's OTP screen, and any partly
	// completed form. It also resets a two-step sign-in back to step one, which is
	// why production run_1787319714987's handoff screenshot showed a pristine
	// "Log in / Enter email, mobile, or username / Next" form while the message
	// described a post-submit failure — two different page states separated by
	// this navigation.
	//
	// Only a page on Venmo's IDENTITY host (`id.venmo.com`, where sign-in, the
	// captcha, and the OTP screen all actually live) is state worth preserving.
	// Every other page — `about:blank` on a fresh run, and the logged-out
	// `venmo.com/` the pre-handoff probe leaves behind — is not somewhere the
	// owner can sign in from, so those still navigate to the real login page
	// (F2). That keeps the existing "hand the owner a real sign-in page, not
	// about:blank" guarantee intact while no longer destroying the one screen
	// the handoff is asking them to act on.
	if (manualPromptSuppressed) {
		throw new Error(
			`${VENMO_LOGIN_CHALLENGE_DURING_REPLAY}: a new sign-in challenge needs owner action after the first handoff`,
		);
	}
	if (!isVenmoSignInUrl(page.url())) {
		await page
			.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 30_000 })
			.catch((): undefined => undefined);
	}
	// Being on the right URL is not the same as having something on screen.
	// `isVenmoSignInUrl` matches on origin alone, so a page that is mid-
	// navigation to a fresh sign-in context satisfies the guard above while
	// rendering only Venmo's pre-hydration skeleton. That is production
	// run_1787537596833: the handoff frame's screenshot is byte-identical
	// (md5 da2529a174ff25c160ceca54cd5ea4ef) to the `venmo-signin-loaded`
	// shell captured 5s earlier, and its aria snapshot is the single line
	// `- iframe [ref=e2]` — an empty placeholder, not the filled password form
	// the owner had been looking at 2s before. The owner was asked to finish
	// signing in on a blank card.
	//
	// Waiting for the page to paint something actionable costs nothing on a
	// healthy handoff (it resolves as soon as the form is up) and converts the
	// blank-surface failure into either a usable screen or an honest message.
	// It never navigates, so the captcha/OTP state-preservation guarantee above
	// is untouched.
	const painted = await waitForActionableHandoffSurface(
		page,
		HANDOFF_PAINT_TIMEOUT_MS,
	);
	if (!painted) {
		// Still hand off — the owner can reload or navigate inside the secure
		// browser — but say so, rather than letting them stare at an empty card
		// wondering what they are supposed to complete.
		await captureLoginState(capture, page, "venmo-handoff-surface-blank");
	}
	await manualBrowserLogin({
		// Deliberately NOT wired with `isProbeSuccessful`: see `EnsureVenmoSessionArgs.assist`'s
		// doc for why no self-poll is safe here yet (it would navigate the owner
		// off their in-progress captcha/OTP screen). `manualBrowserLogin` treats
		// `assist` without `isProbeSuccessful` as a no-op, so this keeps
		// click-first behavior unchanged while staying ready to wire the self-
		// resolve path the moment a navigation-free liveness signal exists.
		...(assist ? { assist } : {}),
		...(capture ? { capture } : {}),
		...(completeAssistance ? { completeAssistance } : {}),
		message: painted ? message : `${message} ${HANDOFF_BLANK_SURFACE_SUFFIX}`,
		page,
		probe: async (): Promise<void> => {
			// Replay only. The owner's completion is what MAKES the form reachable
			// — filling it is still worth doing, since the automation holds the
			// credential the owner does not (run_1787880916346) — but nothing here
			// may probe the result: that navigation is the defect (see this
			// function's doc). `resumeFill` itself, and everything it calls
			// (`loginWithSavedCredentials`'s own post-submit poll), already carries
			// whatever classification it needs; this callback does not add one.
			//
			// NOT wrapped in `.catch()`. `resumeSignInAfterChallenge` already
			// absorbs every PRE-submit failure by returning normally (the replay
			// found no form — the owner's manual completion, unverified, is the
			// honest fallback). The only errors that reach here are POST-submit
			// ones, which arrive already carrying the correct non-retryable
			// classification. Catching them would discard that and let the run fall
			// through as if nothing happened — the exact defect a `.catch(() =>
			// false)` here used to cause.
			if (resumeFill) {
				await resumeFill();
			}
		},
		...(reason ? { reason } : {}),
		sendInteraction,
		timeoutSeconds: 1800,
	});
	return OWNER_HANDOFF_COMPLETE;
}

async function ensureManualSessionWithoutCredentials({
	assist,
	capture,
	checkpoint,
	completeAssistance,
	page,
	sendInteraction,
}: Pick<
	EnsureVenmoSessionArgs,
	"assist" | "capture" | "completeAssistance" | "page" | "sendInteraction"
> & {
	checkpoint: SessionCheckpointFn;
}): Promise<OwnerHandoffComplete> {
	await checkpoint("venmo-signin-manual-required");
	return await waitForManualLogin({
		...(assist ? { assist } : {}),
		...(capture ? { capture } : {}),
		...(completeAssistance ? { completeAssistance } : {}),
		message: MANUAL_LOGIN_WITHOUT_CREDENTIALS_MESSAGE,
		page,
		sendInteraction,
	});
}

/**
 * At most ONE owner prompt per run, enforced at the single boundary every
 * handoff passes through.
 *
 * The replay re-enters `loginWithSavedCredentials`, which can reach FIVE
 * separate prompt sites (the challenge handoff itself, `fillVenmoPassword`'s
 * unrecognized-password-screen branch, `handleVenmoOtpIfPresent`, the
 * post-submit-incomplete handoff, and the no-credentials path). Guarding only
 * the site the replay was launched from left the other four able to ask the
 * owner a second time for the same run — the reviewer's finding, and a real
 * one: an owner who cleared a bot check should never be asked again mid-replay.
 *
 * A depth flag at the boundary is the smallest complete guard. Every site is
 * covered because every site funnels through here, and it cannot drift as new
 * handoff sites are added.
 */
async function withSuppressedManualPrompts<T>(
	run: () => Promise<T>,
): Promise<T> {
	const previous = manualPromptSuppressed;
	manualPromptSuppressed = true;
	try {
		return await run();
	} finally {
		manualPromptSuppressed = previous;
	}
}

/**
 * Hand a pre-credential challenge (bot check / CAPTCHA / device approval) to
 * the owner, then RESUME BY FILLING — not by validating.
 *
 * Production run_1787880916346, 2026-08-28: the page at the signin URL was a
 * DataDome interstitial (`geo.ddc.venmo.com/interstitial/`, only hidden
 * `adsdd*` inputs — no username or password field anywhere in the DOM). The
 * username locator never appeared, so this handoff fired BEFORE any credential
 * was typed. The owner cleared the bot check in the viewer, Venmo then rendered
 * the real sign-in form — and the resume only PROBED. Nothing filled the form
 * that had finally appeared, so the probe saw a signed-out page and the run
 * died `venmo_session_failed` with the owner's work already done.
 *
 * The owner cannot finish this alone by design: the system holds the password
 * and he does not know it. Asking him to "complete sign-in" was asking for the
 * one step only the automation can take. He does the human-only part (the
 * challenge); the automation does the credential part, after.
 *
 * So on resume: if the sign-in form is now present, fill it and let the normal
 * flow continue. Only if it is still absent — or the fill itself fails — do we
 * fall back to validating whatever session the owner may have established by
 * hand, which is the previous behavior and still correct for an owner who
 * signed in manually.
 */
async function requestManualLoginForChallenge({
	assist,
	capture,
	completeAssistance,
	page,
	reason,
	replaySignIn,
	sendInteraction,
}: Pick<
	EnsureVenmoSessionArgs,
	"assist" | "capture" | "completeAssistance" | "page" | "sendInteraction"
> & {
	/**
	 * Resumes saved-credential sign-in on the page the owner reached after the
	 * challenge. Absent for handoffs raised where no credential exists.
	 */
	readonly replaySignIn?: (
		onSubmit: () => void,
	) => Promise<OwnerHandoffComplete | VenmoAccountProbeResult>;
	readonly reason: string;
}): Promise<OwnerHandoffComplete> {
	if (manualPromptSuppressed) {
		throw new Error(
			`${VENMO_LOGIN_CHALLENGE_DURING_REPLAY}: ${reason} appeared after the first owner handoff`,
		);
	}
	return await waitForManualLogin({
		...(assist ? { assist } : {}),
		...(capture ? { capture } : {}),
		...(completeAssistance ? { completeAssistance } : {}),
		message: challengeHandoffMessage(reason, replaySignIn !== undefined),
		page,
		...(replaySignIn
			? {
					resumeFill: async () => {
						await withSuppressedManualPrompts(() =>
							resumeSignInAfterChallenge(replaySignIn),
						);
					},
				}
			: {}),
		sendInteraction,
	});
}

/**
 * The owner-facing sentence, split by what the owner can actually do.
 *
 * When we hold the credentials, naming "sign in" first is a false ask — see
 * `login-credentials.ts`'s note on page-shaped messages hiding
 * credential-shaped truths. Name the challenge, and say the rest is automatic.
 */
function challengeHandoffMessage(
	reason: string,
	hasCredentials: boolean,
): string {
	if (hasCredentials) {
		return `Venmo is showing a security check instead of the sign-in form (${reason}). Complete the check — CAPTCHA, device approval, or verification — in the secure browser, then respond success. Your stored credentials are entered automatically afterward; you do not need the password.`;
	}
	return `Venmo did not render the expected sign-in form (${reason}). Complete sign-in — including any device approval, CAPTCHA, or verification step — in the secure browser, then respond success.`;
}

/**
 * Resume a pre-credential challenge from the page the owner reached.
 *
 * The first version of this filled username+password and returned `true`,
 * leaving the form sitting UNSUBMITTED while `waitForManualLogin` probed it.
 * Independent review caught that, and it was the right catch: filling is not
 * signing in. It skipped `clickVenmoLoginSubmit` and its
 * `venmo_login_submit_missing` guard, the `onCredentialSubmit`
 * retry-classification marker, the `venmo_credential_submit` diagnostic and the
 * durable sign-in progress line, the `domcontentloaded` wait, `handleVenmoOtpIfPresent`, and the POLLED
 * post-submit verify — each of which exists because a real run once failed
 * without it.
 *
 * Re-entering `loginWithSavedCredentials` preserves the common submit and
 * verification path. Its replay entry skips navigation and accepts either an
 * identifier screen or the password screen reached after a solved CAPTCHA.
 *
 * Nothing here reports liveness — see `waitForManualLogin`'s doc for why
 * nothing probes after a handoff. This only decides whether a failure
 * partway through the replay should propagate (a real password reached
 * Venmo, so the failure is that submission's own diagnosis) or be absorbed
 * (the replay found no form at all, so the caller's honest fallback is simply
 * that the handoff is over, unverified).
 */
async function resumeSignInAfterChallenge(
	replaySignIn: (
		onSubmit: () => void,
	) => Promise<OwnerHandoffComplete | VenmoAccountProbeResult>,
): Promise<void> {
	let submitted = false;
	try {
		await replaySignIn(() => {
			submitted = true;
		});
	} catch (error) {
		// Do NOT flatten. A failure AFTER the password reached Venmo — a
		// post-submit verify, an OTP step, a settle timeout — carries its own
		// classification (notably the non-retryable
		// `venmo_post_submit_probe_transport_error`). Swallowing it here would
		// discard that diagnosis in favor of a generic "handoff complete" that
		// hides what actually happened after a real password went out.
		//
		// Verification can already be in flight after the owner's challenge.
		// Preserve its timeout even if this replay did not submit a password.
		if (
			submitted ||
			(error instanceof Error &&
				(error.message.startsWith(VENMO_LOGIN_CHALLENGE_DURING_REPLAY) ||
					error.message.startsWith("venmo_login_did_not_complete:")))
		) {
			throw error;
		}
	}
}

type ManualHandoff = Pick<
	EnsureVenmoSessionArgs,
	| "assist"
	| "capture"
	| "completeAssistance"
	| "page"
	| "postSubmitSettleTimeoutMs"
	| "sendInteraction"
>;

/**
 * Fill the password field, advancing Venmo's two-step sign-in when needed.
 *
 * Venmo's current flow (live `run_1787164654406`) is identifier -> `Next` ->
 * password on a SECOND screen. The one-screen shape is still handled first and
 * costs nothing: if a password field is already visible, this fills it and
 * returns without ever clicking anything.
 *
 * Returns `null` when the password was filled and the caller should continue
 * to the password submit; returns a probe result when the flow was handed to
 * the owner instead. Throws {@link VENMO_PASSWORD_SCREEN_TIMEOUT} when the
 * second screen never arrives for a reason we cannot attribute.
 *
 * THIS FUNCTION NEVER MARKS THE CREDENTIAL AS SUBMITTED. The click it performs
 * sends the IDENTIFIER only — an email/username, not a secret — so the
 * `onCredentialSubmit` marker and its non-retryable classification stay with
 * the password submit in {@link loginWithSavedCredentials}. Firing the marker
 * here would classify every identifier-screen fault as "a password went out",
 * permanently terminalling runs that cost nothing to retry.
 */
async function fillVenmoPassword(
	args: ManualHandoff & { password: string; passwordScreenTimeoutMs?: number },
): Promise<OwnerHandoffComplete | null> {
	const {
		assist,
		capture,
		completeAssistance,
		page,
		password,
		passwordScreenTimeoutMs = PASSWORD_SCREEN_TIMEOUT_MS,
		sendInteraction,
	} = args;
	const passwordIn = visibleVenmoPasswordInput(page);
	// A visible password box is NOT proof of a one-screen form. Venmo's step-one
	// screen renders an UNNAMED `input[type="password"]` alongside the
	// `login_email` identifier field (live CDP reading, run_1787164654406 — see
	// USERNAME_SELECTOR's doc), and PASSWORD_SELECTOR's third alternative
	// matches it. Treating that as "both fields are here, fill and submit" typed
	// the password into screen one and then clicked `Next`, which submits the
	// IDENTIFIER alone: Venmo stayed on step one, the post-submit probe read
	// dead, and the run handed off with the post_submit copy ("automated sign-in
	// did not complete") ~5s in, having never sent the password. That is
	// production run_1787319714987.
	//
	// The discriminator is the step-one control, not the password box: `#btnNext`
	// exists only while the identifier screen is up. So a page showing a password
	// field AND a step-one control is screen one and must be advanced; a password
	// field with no step-one control is a genuine one-screen form.
	const stepOneControl = page.locator(STEP_ONE_SUBMIT_SELECTOR).first();
	const onStepOne = await locatorIsVisible(stepOneControl);
	if (!onStepOne && (await locatorIsVisible(passwordIn))) {
		await passwordIn.fill(password);
		return null;
	}
	// Two-step flow: advance past the identifier-only screen. `#btnNext` is
	// Venmo's current step-one control; the semantic "Next" name inside
	// clickVenmoLoginSubmit matches it first when the accessible name is
	// present.
	if (!(await clickVenmoLoginSubmit(page, [STEP_ONE_SUBMIT_SELECTOR]))) {
		// No way to advance at all. This is the genuinely-unrecognized page the
		// handoff exists for, so it hands off rather than throwing — nothing has
		// been submitted, and the owner can still finish by hand.
		await captureLoginState(capture, page, "venmo-step-one-submit-missing");
		return await requestManualLoginForChallenge({
			...(assist ? { assist } : {}),
			...(capture ? { capture } : {}),
			...(completeAssistance ? { completeAssistance } : {}),
			page,
			reason: "could not advance past the sign-in identifier step",
			sendInteraction,
		});
	}
	await captureLoginState(capture, page, "venmo-identifier-submitted");
	if (await waitForVenmoPasswordScreen(page, passwordScreenTimeoutMs)) {
		// Re-resolved here, after step two rendered — not `passwordIn`'s match
		// from before the click. The caller reads the value back before submit.
		await visibleVenmoPasswordInput(page).fill(password);
		return null;
	}
	// The password screen did not arrive within the bound. A rendered captcha is
	// the one cause we can attribute and the one the owner can actually resolve,
	// so it routes to the existing manual path with an honest message rather
	// than to a named failure they cannot act on. Checked only HERE — after a
	// real stall — because Venmo embeds reCAPTCHA on healthy sign-ins too.
	await captureLoginState(capture, page, "venmo-password-screen-missing");
	if (await hasVenmoCaptcha(page)) {
		return await waitForManualLogin({
			...(assist ? { assist } : {}),
			...(capture ? { capture } : {}),
			...(completeAssistance ? { completeAssistance } : {}),
			message:
				"Venmo is showing a human-verification challenge (CAPTCHA) that the connector will not attempt to solve. " +
				"Complete the challenge and finish signing in to Venmo in the secure browser, then respond success.",
			page,
			reason: "captcha",
			sendInteraction,
		});
	}
	// No captcha, no password screen, and no evidence of what Venmo did. Fail
	// with a named, bounded error rather than falling through into the OTP path,
	// where an absent password field would be misread as a verification prompt
	// and fabricate a code demand the owner never received.
	throw new Error(
		`${VENMO_PASSWORD_SCREEN_TIMEOUT}: the password step did not render within ${passwordScreenTimeoutMs}ms after the identifier was submitted`,
	);
}

/**
 * Handle Venmo's post-submit verification step, if one rendered. A usable OTP
 * input takes the existing interaction path. The prior SMS offer is a distinct
 * state: it must dispatch the code and wait for that input before it can use
 * the same interaction path. Returns `null` when no verification step was
 * detected (the caller proceeds to the final session probe).
 *
 * A supplied code is submitted, then {@link waitForVenmoOtpSubmit} waits for
 * Venmo to leave identity before reporting {@link OWNER_HANDOFF_COMPLETE}.
 * No account probe runs here: collection remains the liveness authority.
 * A cancelled interaction returns the same unverified handoff without a submit.
 */
async function handleVenmoOtpIfPresent(
	args: ManualHandoff,
): Promise<OwnerHandoffComplete | null> {
	const { assist, capture, completeAssistance, page, sendInteraction } = args;
	const bodyText = (
		await page
			.locator("body")
			.innerText()
			.catch((): string => "")
	).slice(0, 1000);
	// A usable code input is what makes this an OTP challenge. Matching copy
	// alone still routes to a handoff below rather than a prompt, but a code box
	// that is merely RENDERED is not evidence either: a disabled field reports
	// itself visible, so `locatorIsVisible` alone let an inert box demand a code
	// Venmo never sent.
	const usableOtpInput = await hasUsableVenmoOtpInput(page);
	const smsOfferPresent =
		SMS_OFFER_TEXT_RE.test(bodyText) &&
		(await locatorIsVisible(
			page.locator(SMS_OFFER_SEND_CODE_SELECTOR).first(),
		));
	if (
		!(usableOtpInput || OTP_PROMPT_TEXT_RE.test(bodyText) || smsOfferPresent)
	) {
		return null;
	}
	await captureLoginState(capture, page, "venmo-otp-detected");
	if (!usableOtpInput) {
		if (smsOfferPresent) {
			await submitVenmoSmsOffer(page);
			// Re-enter only after a real, usable input arrived. This preserves the
			// existing OTP interaction, validation, fill, and submit behavior.
			return await handleVenmoOtpIfPresent(args);
		}
		// Either the prompt copy matched with no known input shape, or an input
		// rendered that cannot accept a code. Hand off rather than guess a
		// selector for a UI we can't confirm — and never fabricate a code demand.
		return await requestManualLoginForChallenge({
			...(assist ? { assist } : {}),
			...(capture ? { capture } : {}),
			...(completeAssistance ? { completeAssistance } : {}),
			page,
			reason: "verification step did not match a known input",
			sendInteraction,
		});
	}
	// Last line of defense before the owner is asked for a secret. Classification
	// already required a usable code input, but Venmo can re-render or navigate
	// between that check and this one. Fail loudly with a named error rather than
	// prompting against a page that cannot accept a code.
	if (!(await hasUsableVenmoOtpInput(page))) {
		throw new Error("venmo_otp_input_missing");
	}
	const resp = await sendInteraction({
		kind: "otp",
		message:
			"Venmo requires a verification code. Enter the code sent to your phone or email:",
		schema: {
			type: "object",
			properties: { code: { type: "string", pattern: "^\\d{4,8}$" } },
			required: ["code"],
		},
		timeout_seconds: 300,
	});
	const code = resp.data?.code ?? resp.value ?? null;
	if (!code) {
		// The owner's response to the code interaction resolved without a code —
		// cancelled or dismissed. Nothing was submitted, so there is nothing to
		// probe for: nothing here may run a page-context probe/navigation after
		// an owner interaction response, the same invariant `waitForManualLogin`
		// enforces for every other handoff. Report the handoff as over,
		// unverified, exactly like those paths.
		return OWNER_HANDOFF_COMPLETE;
	}
	if (!(await fillVenmoOtpCode(page, code))) {
		// Nothing was typed, so nothing is submitted: hand the screen to the
		// owner rather than guess at a layout this module has not seen.
		return await requestManualLoginForChallenge({
			...args,
			reason: "verification code input layout changed or is unsupported",
		});
	}
	const validationBeforeSubmit = await venmoOtpValidationState(page);
	await clickVenmoLoginSubmit(page).catch((): boolean => false);
	await waitForVenmoOtpSubmit(args, validationBeforeSubmit);
	await captureLoginState(capture, page, "venmo-otp-after-submit");
	// The code was submitted — real automation the owner could not do
	// themselves — but collection, not this probe, is the next liveness
	// authority: see this function's doc.
	return OWNER_HANDOFF_COMPLETE;
}

const OTP_REJECTION_TEXT_RE = /incorrect|invalid|expired|wrong/i;
const OTP_VALIDATION_READ_TIMEOUT_MS = 250;

/** Only validation attached to the OTP input can reject this submission. */
async function venmoOtpValidationState(
	page: Page,
): Promise<{ invalid: boolean; errorText: string }[]> {
	return await Promise.all(
		(await usableVenmoOtpInputs(page)).map(async (input) => {
			const [invalid, describedBy] = await Promise.all([
				input
					.getAttribute("aria-invalid", {
						timeout: OTP_VALIDATION_READ_TIMEOUT_MS,
					})
					.catch((): null => null),
				input
					.getAttribute("aria-describedby", {
						timeout: OTP_VALIDATION_READ_TIMEOUT_MS,
					})
					.catch((): null => null),
			]);
			const descriptions = await Promise.all(
				(describedBy ?? "")
					.split(/\s+/)
					.filter(Boolean)
					.map(async (id) => {
						const escapedId = id
							.replaceAll("\\", "\\\\")
							.replaceAll('"', '\\"');
						return await page
							.locator(`[id="${escapedId}"]`)
							.innerText({ timeout: OTP_VALIDATION_READ_TIMEOUT_MS })
							.catch((): string => "");
					}),
			);
			return {
				invalid: invalid === "true",
				errorText: descriptions
					.filter((text) => OTP_REJECTION_TEXT_RE.test(text))
					.join(" "),
			};
		}),
	);
}

/**
 * Preserve the identity document until Venmo finishes verifying the code.
 *
 * Live HAR, 2026-10-21 16:14 UTC: verifyAuthflowChallenge was aborted when
 * the caller navigated to venmo.com 59ms after submit. The identity SPA had
 * already satisfied domcontentloaded; only the provider leaving identity
 * makes the next navigation safe. This also protects codes from the SMS offer.
 *
 * Visible CAPTCHA or rejected-code screens use the existing manual handoff.
 * An unchanged input alone is not a rejection: it can persist during the XHR.
 * A bounded wait expiring says the login is incomplete, not session_expired.
 */
async function waitForVenmoOtpSubmit(
	args: ManualHandoff,
	validationBeforeSubmit: Awaited<ReturnType<typeof venmoOtpValidationState>>,
): Promise<void> {
	const { page, postSubmitSettleTimeoutMs = POST_SUBMIT_SETTLE_TIMEOUT_MS } =
		args;
	const deadline = Date.now() + postSubmitSettleTimeoutMs;
	while (isVenmoSignInUrl(page.url()) && Date.now() < deadline) {
		if (await hasVenmoCaptcha(page)) {
			await requestManualLoginForChallenge({ ...args, reason: "captcha" });
			return;
		}
		const validationNow = await venmoOtpValidationState(page);
		const rejected = validationNow.some((current, index) => {
			const previous = validationBeforeSubmit[index];
			return (
				(current.invalid && !previous?.invalid) ||
				(current.errorText !== "" && current.errorText !== previous?.errorText)
			);
		});
		if (rejected) {
			await requestManualLoginForChallenge({
				...args,
				reason: "verification code was not accepted",
			});
			return;
		}
		await page.waitForTimeout(
			Math.min(
				POST_SUBMIT_POLL_INTERVAL_MS,
				Math.max(0, deadline - Date.now()),
			),
		);
	}
	if (isVenmoSignInUrl(page.url())) {
		throw new Error(
			`venmo_login_did_not_complete: no sign-in outcome within ${postSubmitSettleTimeoutMs}ms after verification code submit`,
		);
	}
}

/**
 * Type the owner's code into the page's usable OTP inputs. Returns `false`,
 * having typed nothing, when the layout cannot take the code.
 *
 * Re-selects instead of reusing what classification saw: the page may have
 * re-rendered while the owner fetched the code, and the unfiltered first match
 * can be a hidden or disabled duplicate. Two layouts are supported — one field
 * whose `maxlength` (absent or negative means unlimited) fits the whole code,
 * or one `maxlength=1` box per digit. A partial entry into any other layout
 * would submit a wrong code, so the caller hands off instead.
 */
async function fillVenmoOtpCode(page: Page, code: string): Promise<boolean> {
	const inputs = await usableVenmoOtpInputs(page);
	const maxLengths = await Promise.all(
		inputs.map((input) => input.getAttribute("maxlength")),
	);
	const singleField =
		inputs.length === 1 &&
		(maxLengths[0] === null ||
			Number(maxLengths[0]) < 0 ||
			Number(maxLengths[0]) >= code.length);
	const boxPerDigit =
		inputs.length > 1 &&
		inputs.length === code.length &&
		maxLengths.every((length) => length === "1");
	if (!(singleField || boxPerDigit)) {
		return false;
	}
	// One fill per box, in DOM order: that preserves the provider's own
	// focus/auto-advance behavior between digits.
	for (const [i, input] of inputs.entries()) {
		await input.fill(singleField ? code : code.charAt(i));
	}
	return true;
}

/**
 * Drive Venmo's own web sign-in form with the owner's saved credentials.
 * This assists login only — every branch that hits an unexpected UI (no
 * username field, no OTP match against the copy Venmo actually renders)
 * hands off to the owner rather than guessing further, exactly like
 * amazon.ts/reddit.ts.
 */
/** Bundles the assist/completeAssistance forwarding once so call sites spread one object instead of two separate conditionals each. */
function venmoAssistHooks({
	assist,
	completeAssistance,
}: {
	assist: EnsureVenmoSessionArgs["assist"];
	completeAssistance: EnsureVenmoSessionArgs["completeAssistance"];
}): Pick<EnsureVenmoSessionArgs, "assist" | "completeAssistance"> {
	return {
		...(assist ? { assist } : {}),
		...(completeAssistance ? { completeAssistance } : {}),
	};
}

/**
 * Name the most specific cause we can see for a login that never settled.
 * Called only after the post-submit bound has expired; see
 * {@link loginWithSavedCredentials}.
 */
async function unsettledVenmoLoginError(
	page: Page,
	postSubmitSettleTimeoutMs: number,
): Promise<Error> {
	// Checked BEFORE the v3 script: the script loads on healthy sign-ins too,
	// whereas an empty password field on the password step is direct evidence
	// the form did not keep (or Venmo cleared) the password. Live run,
	// 2026-10-21: an empty submit stalled exactly like this and was
	// misreported as an invisible scoring challenge.
	if (await venmoPasswordStepShowsEmptyField(page)) {
		return new Error(
			`${VENMO_PASSWORD_FIELD_EMPTY_AFTER_SUBMIT}: Venmo still showed the password step with an empty password field ${postSubmitSettleTimeoutMs}ms after Log in was clicked. The form did not keep the password, or Venmo cleared it; look for a "Required" or wrong-password message on the page.`,
		);
	}
	// A filled password screen that remains on the identity host is observable;
	// the presence of Venmo's v3 script cannot prove that its score caused it.
	const heldPassword = await visibleVenmoPasswordInput(page)
		.inputValue({ timeout: 1000 })
		.catch((): null => null);
	if (
		isVenmoSignInUrl(page.url()) &&
		!(await locatorIsVisible(page.locator(STEP_ONE_SUBMIT_SELECTOR).first())) &&
		heldPassword !== null &&
		heldPassword !== ""
	) {
		return new Error(
			`${VENMO_PASSWORD_SUBMIT_STALLED}: Venmo still showed the password step ${postSubmitSettleTimeoutMs}ms after one Log in click, with no completed sign-in or verification step. The browser trace is needed to identify why it did not advance.`,
		);
	}
	// Venmo's reCAPTCHA Enterprise v3 script is reported as context only. It
	// loads on successful sign-ins too, so its presence does not show that a
	// score blocked this one. On 2026-10-21 a stall reported as a v3 verdict
	// was really an empty password submit.
	const scoringContext = (await pageLoadedInvisibleScoringChallenge(page))
		? " Venmo's background reCAPTCHA v3 check was loaded; it also loads on successful sign-ins, so it does not show the cause."
		: "";
	return new Error(
		`venmo_login_did_not_complete: no sign-in outcome within ${postSubmitSettleTimeoutMs}ms.${scoringContext}`,
	);
}

async function loginWithSavedCredentials({
	assist,
	attempt = 0,
	capture,
	checkpoint,
	completeAssistance,
	onCredentialSubmit,
	page,
	passwordScreenTimeoutMs,
	postSubmitSettleTimeoutMs = POST_SUBMIT_SETTLE_TIMEOUT_MS,
	progress = noopProgress,
	sendInteraction,
	username,
	password,
}: Pick<
	EnsureVenmoSessionArgs,
	| "assist"
	| "capture"
	| "completeAssistance"
	| "page"
	| "passwordScreenTimeoutMs"
	| "postSubmitSettleTimeoutMs"
	| "progress"
	| "sendInteraction"
> & {
	/**
	 * 0 on the first entry; 1 when re-entered after the owner cleared a
	 * pre-credential challenge. Bounds that re-entry to a single replay.
	 */
	attempt?: 0 | 1;
	checkpoint: SessionCheckpointFn;
	onCredentialSubmit?: () => void;
	password: string;
	username: string;
}): Promise<OwnerHandoffComplete | VenmoAccountProbeResult> {
	const assistHooks = venmoAssistHooks({ assist, completeAssistance });
	// A completed owner handoff can leave Venmo on the identifier step, the
	// password step, or an authenticated page. A new navigation would discard
	// the state produced by the CAPTCHA the owner just solved.
	if (
		attempt === 1 &&
		!isVenmoSignInUrl(page.url()) &&
		!(await locatorIsVisible(page.locator(USERNAME_SELECTOR).first())) &&
		!(await locatorIsVisible(visibleVenmoPasswordInput(page)))
	) {
		return OWNER_HANDOFF_COMPLETE;
	}
	if (attempt === 0) {
		await page
			.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 30_000 })
			.catch((): undefined => undefined);
	}
	await captureLoginState(capture, page, "venmo-login-page");
	await checkpoint("venmo-signin-loaded");

	// A one-screen form has both fields and still needs its identifier filled.
	// Only the password-only screen proves the identifier step already finished.
	const resumeOnPasswordStep =
		attempt === 1 &&
		!(await locatorIsVisible(page.locator(STEP_ONE_SUBMIT_SELECTOR).first())) &&
		!(await locatorIsVisible(page.locator(USERNAME_SELECTOR).first())) &&
		(await locatorIsVisible(visibleVenmoPasswordInput(page)));
	const userIn = page.locator(USERNAME_SELECTOR).first();
	const usernameAppeared = resumeOnPasswordStep
		? false
		: await userIn
				.waitFor({ state: "visible", timeout: 10_000 })
				.then((): true => true)
				.catch((): false => false);
	if (!(resumeOnPasswordStep || usernameAppeared)) {
		if (attempt === 1) {
			// Preserve the solved challenge while OTP or verification settles.
			const outcome = await pollForLiveSessionAfterSubmit(
				{
					...assistHooks,
					...(capture ? { capture } : {}),
					page,
					postSubmitSettleTimeoutMs,
					sendInteraction,
				},
				postSubmitSettleTimeoutMs,
			);
			if (outcome.settled && !isVenmoSignInUrl(page.url())) {
				if (outcome.handoff) return outcome.handoff;
				if (outcome.probe?.live) return outcome.probe;
			}
			throw new Error(
				`venmo_login_did_not_complete: no sign-in outcome within ${postSubmitSettleTimeoutMs}ms after challenge replay`,
			);
		}
		return await requestManualLoginForChallenge({
			...assistHooks,
			...(capture ? { capture } : {}),
			page,
			reason: (await hasVenmoCaptcha(page))
				? "captcha"
				: "sign-in form did not render",
			// Resume on the owner's current page after the check. `attempt`
			// bounds it: the replay runs with attempt=1, whose challenge branch no
			// longer re-arms, so a provider trading bot checks cannot loop.
			...(attempt === 0
				? {
						replaySignIn: (onSubmit: () => void) =>
							loginWithSavedCredentials({
								...assistHooks,
								...(capture ? { capture } : {}),
								attempt: 1,
								checkpoint,
								// Chain, do not replace: the run's own marker still fires (it
								// drives retry classification in session-establish.ts), and the
								// replay additionally records that a password reached Venmo so
								// the following probe can be classified `post_submit` per B4.
								onCredentialSubmit: () => {
									onCredentialSubmit?.();
									onSubmit();
								},
								page,
								password,
								...(passwordScreenTimeoutMs === undefined
									? {}
									: { passwordScreenTimeoutMs }),
								...(postSubmitSettleTimeoutMs === undefined
									? {}
									: { postSubmitSettleTimeoutMs }),
								progress,
								sendInteraction,
								username,
							}),
					}
				: {}),
			sendInteraction,
		});
	}
	if (usernameAppeared) {
		await userIn.fill(username);
	}

	// Two-step flow, submit 1 of 2: `fillVenmoPassword` may click Venmo's `Next`
	// control to reach the password screen. That click sends the IDENTIFIER, not
	// a secret, so it deliberately does NOT fire `onCredentialSubmit` — see that
	// function's doc.
	const passwordHandoff = await fillVenmoPassword({
		...assistHooks,
		...(capture ? { capture } : {}),
		page,
		password,
		...(passwordScreenTimeoutMs === undefined
			? {}
			: { passwordScreenTimeoutMs }),
		sendInteraction,
	});
	if (passwordHandoff) {
		return passwordHandoff;
	}

	await captureLoginState(capture, page, "venmo-login-before-submit");
	await checkpoint("venmo-password-submit");
	// Never click "Log in" on a field that does not hold the password. Live run,
	// 2026-10-21: the fill went into step one's box, step two rendered an empty
	// field, and the submit was blocked by Venmo's "Required" validation. Checked
	// HERE, after the checkpoint, so nothing runs between this read and the click.
	// Nothing has been submitted yet, so the owner can still finish by hand.
	if (!(await confirmVenmoPasswordHeld(page, password))) {
		await captureLoginState(capture, page, "venmo-password-not-held");
		return await requestManualLoginForChallenge({
			...assistHooks,
			...(capture ? { capture } : {}),
			page,
			reason: "password field did not accept input",
			sendInteraction,
		});
	}
	// Submit 2 of 2 — the one that sends the saved PASSWORD. Everything after
	// this line is post-submit: the marker fires here and only here, and it must
	// stay immediately after the click that succeeded so no branch can reach the
	// post-submit probes without having set it.
	if (!(await clickVenmoLoginSubmit(page))) {
		await captureLoginState(capture, page, "venmo-login-submit-missing");
		throw new Error("venmo_login_submit_missing");
	}
	onCredentialSubmit?.();
	// Durable, non-secret marker: no credential value, just the fact and phase.
	// Before this, the run spine had no way to distinguish "the saved password
	// was submitted and Venmo rejected it" from "the flow never got this far" —
	// `onCredentialSubmit` only flips an in-process retry-classification flag
	// (session-establish.ts) and was never itself observable in spine_events.
	connectorDiagnostic("venmo", "venmo_credential_submit", {
		detail: "saved password submitted to sign-in form, awaiting result",
	});
	await progress("Signing in to Venmo with your saved password");
	await page
		.waitForLoadState("domcontentloaded", { timeout: 30_000 })
		.catch((): null => null);
	await captureLoginState(capture, page, "venmo-login-after-submit");
	await checkpoint("venmo-2fa-decision");

	// Every post-submit step hands off with the same context: the OTP check,
	// the settle poll (which re-checks for late verification steps), and the
	// final fallback below.
	const postSubmitHandoff: ManualHandoff = {
		postSubmitSettleTimeoutMs,
		...assistHooks,
		...(capture ? { capture } : {}),
		page,
		sendInteraction,
	};
	const otpHandoff = await handleVenmoOtpIfPresent(postSubmitHandoff);
	if (otpHandoff) {
		return otpHandoff;
	}

	await checkpoint("venmo-final-verify");
	// post_submit: this is the direct outcome check for the password submit
	// above — see probeVenmoAccount's B4 doc for why a transport fault here
	// must not be classified the same as a fault that happened before any
	// password was ever typed.
	//
	// POLLED, not sampled once. Venmo's sign-in submits over XHR and never
	// navigates, so the `waitForLoadState("domcontentloaded")` above returns
	// immediately and guarantees nothing about the login having completed.
	// A single probe here therefore asks "are we signed in?" while the request
	// is still in flight, gets `dead` because Venmo has not answered yet, and
	// throws `venmo_login_incomplete_after_submit` on a login that was about to
	// succeed.
	//
	// Proven from the failed run's retained capture frames (2026-08-26,
	// run_1787774371364, `fixture-captures/venmo/raw/2026-08-26T19-59-31-630Z/`):
	// `venmo-login-after-submit.png` shows the password screen reached, the
	// identifier resolved to the owner's real account, the password field
	// filled, and the submit button rendering a SPINNER — the POST still in
	// flight. `session-establish-venmo-final-verify.png`, captured ~1s later, is
	// pixel-identical: still spinning. The credentials and the flow were both
	// correct; only the verification was early.
	//
	// Same class as the identifier read-back guard added earlier in this file:
	// verify AFTER the async settles, never during. Bounded by
	// POST_SUBMIT_SETTLE_TIMEOUT_MS so a genuinely failed login still fails —
	// a poll that cannot end is the unbounded-await defect wearing a fix's
	// clothes.
	const settleOutcome = await pollForLiveSessionAfterSubmit(
		postSubmitHandoff,
		postSubmitSettleTimeoutMs,
	);
	// A verification step that rendered during the poll was handed to the owner;
	// that handoff is this login's outcome, exactly like `otpHandoff` above.
	if (settleOutcome.handoff) {
		return settleOutcome.handoff;
	}
	if (!settleOutcome.settled) {
		// Never reached an observable outcome. Say THAT — an unsettled login is
		// not evidence that the owner's password is wrong, and reporting it as a
		// rejection is how a working credential gets blamed for a slow provider.
		await captureLoginState(capture, page, "venmo-login-did-not-settle");
		throw await unsettledVenmoLoginError(page, postSubmitSettleTimeoutMs);
	}
	const finalProbe = settleOutcome.probe;
	if (finalProbe?.live) {
		return finalProbe;
	}
	return await requestManualLoginForChallenge({
		...postSubmitHandoff,
		reason: "automated sign-in did not complete",
	});
}

/**
 * Establish a Venmo browser session, or throw if establishment fails.
 *
 * Resolves with a {@link VenmoAccountProbeResult} on the paths that actually
 * probed — an already-live session, or a completed automated sign-in — and
 * with `null` on every path that ended in an owner handoff (including a
 * replay the handoff triggered). `null` means "the owner's turn is over",
 * NOT "the session is live": those paths deliberately no longer probe,
 * because doing so navigated across origins and destroyed the session the
 * owner had just created (see {@link waitForManualLogin}). The collection
 * step re-establishes origin and fetches `/account` itself, so a handoff
 * that did not really sign in fails there as a named, non-retryable
 * `venmo_session_expired` rather than being asserted — falsely — here.
 *
 * The `null` is load-bearing: returning a fabricated `{ live: true }` would
 * let a caller believe a check happened that never did.
 */
async function signInToVenmo({
	assist,
	capture,
	checkpoint = noopCheckpoint,
	completeAssistance,
	credentials = {},
	onCredentialSubmit,
	page,
	passwordScreenTimeoutMs,
	postSubmitSettleTimeoutMs,
	progress,
	sendInteraction,
}: EnsureVenmoSessionArgs): Promise<VenmoAccountProbeResult | null> {
	await checkpoint("venmo-auth-probe");
	const initial = await probeVenmoAccount(page);
	if (initial.live) {
		await checkpoint("venmo-session-already-live");
		return initial;
	}

	const username = credentials.VENMO_USERNAME;
	const password = credentials.VENMO_PASSWORD;
	if (!(username && password)) {
		await ensureManualSessionWithoutCredentials({
			...(assist ? { assist } : {}),
			...(capture ? { capture } : {}),
			checkpoint,
			...(completeAssistance ? { completeAssistance } : {}),
			page,
			sendInteraction,
		});
		// Owner handoff, no probe — see this function's doc.
		return null;
	}

	const result = await loginWithSavedCredentials({
		...(assist ? { assist } : {}),
		...(capture ? { capture } : {}),
		checkpoint,
		...(completeAssistance ? { completeAssistance } : {}),
		...(onCredentialSubmit ? { onCredentialSubmit } : {}),
		page,
		...(passwordScreenTimeoutMs === undefined
			? {}
			: { passwordScreenTimeoutMs }),
		...(postSubmitSettleTimeoutMs === undefined
			? {}
			: { postSubmitSettleTimeoutMs }),
		...(progress ? { progress } : {}),
		sendInteraction,
		username,
		password,
	});
	if (result === OWNER_HANDOFF_COMPLETE) {
		// Owner handoff, no probe — see this function's doc.
		return null;
	}
	if (result.live) {
		return result;
	}
	throw new Error("venmo_login_incomplete_after_submit");
}

export const ensureVenmoSession = hideTypedValues(signInToVenmo);
