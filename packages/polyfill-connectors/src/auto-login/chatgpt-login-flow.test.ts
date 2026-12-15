// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import type { BrowserContext, Locator, Page } from "playwright";
import type {
	InteractionRequest,
	InteractionResponse,
} from "../connector-runtime.ts";
import {
	createWireObservationSink,
	type ObservationMessage,
	observationBasisOf,
	setObservationSink,
} from "../observation.ts";
import {
	CHATGPT_EMAIL_INPUT_EXPECTATION,
	CHATGPT_SIGN_IN_STEP,
	ensureChatGptSession,
} from "./chatgpt.ts";

/**
 * Regression coverage for the unexpected-login-UI (Cloudflare-challenge)
 * fallback. The operator is told to "complete login in the streaming
 * companion." Completing that manual step must let the connector continue when
 * the session is now active, and must only fail when login still has not
 * happened. Earlier the connector threw `chatgpt_login_unexpected_ui`
 * unconditionally after the operator's manual step, so "I completed login"
 * always ended the run even after a successful challenge.
 */

// Streaming registration env must be unset so the manual-action handoff fails
// closed (no CDP/network) and the test exercises only the login control flow.
const STREAMING_ENV_KEYS = [
	"PDPP_RUN_ID",
	"PDPP_REFERENCE_BASE_URL",
	"PDPP_STREAMING_REGISTRATION_TOKEN",
	"PDPP_LOCAL_DEVICE_TOKEN",
] as const;

function makeContext(): BrowserContext {
	return {} as BrowserContext;
}

const noopLocator: Pick<
	Locator,
	"click" | "count" | "fill" | "first" | "waitFor"
> = {
	click: (): Promise<void> => Promise.resolve(),
	count: (): Promise<number> => Promise.resolve(0),
	fill: (_value: string): Promise<void> => Promise.resolve(),
	first(): Locator {
		return noopLocator as Locator;
	},
	// Never-visible: clickFirstVisible / hasVisibleText resolve to "not found".
	waitFor: (): Promise<void> => Promise.reject(new Error("not visible")),
};

/**
 * A page whose login inputs never appear (the Cloudflare-challenge shape) and
 * whose session probe (`page.evaluate`) reports active/inactive on demand.
 */
function makeChallengePage(sessionActive: () => boolean): Page {
	const fake: Pick<
		Page,
		| "context"
		| "evaluate"
		| "getByRole"
		| "getByText"
		| "goto"
		| "locator"
		| "url"
		| "waitForTimeout"
	> = {
		context(): BrowserContext {
			return makeContext();
		},
		// checkSession() expects { user } when active; checkLoggedInViaDOM() expects
		// a boolean. Returning the active flag for both keeps the probe honest.
		evaluate(fn: unknown): Promise<unknown> {
			const active = sessionActive();
			// The DOM probe returns a boolean; the session probe returns an object.
			if (
				typeof fn === "function" &&
				fn.toString().includes("querySelectorAll")
			) {
				return Promise.resolve(active);
			}
			return Promise.resolve(active ? { user: { id: "u" } } : null);
		},
		getByRole(): Locator {
			return noopLocator as Locator;
		},
		getByText(): Locator {
			return noopLocator as Locator;
		},
		goto(): ReturnType<Page["goto"]> {
			return Promise.resolve(null);
		},
		locator(): Locator {
			return noopLocator as Locator;
		},
		url(): string {
			return "https://auth.openai.com/login";
		},
		waitForTimeout(): Promise<void> {
			return Promise.resolve();
		},
	};
	return fake as Page;
}

/**
 * ChatGPT's sign-in pair as the runtime hands it to `ensureChatGptSession`.
 *
 * Formerly this suite set `process.env.CHATGPT_USERNAME` / `_PASSWORD` around
 * each test. `ensureChatGptSession` now takes the connection's credentials as
 * an argument (see `login-credentials.ts`), so the fixture is a plain object
 * passed straight into the call.
 */
const CHATGPT_TEST_CREDENTIALS = Object.freeze({
	CHATGPT_PASSWORD: "test-password",
	CHATGPT_USERNAME: "test-user@example.com",
});

/**
 * Runs `run` with the streaming env cleared, so the manual-action handoff
 * fails closed (no CDP/network) and the test exercises only the login
 * control flow.
 */
async function withClearedStreamingEnv(
	run: () => Promise<void>,
): Promise<void> {
	const prior = new Map<string, string | undefined>();
	for (const key of STREAMING_ENV_KEYS) {
		prior.set(key, process.env[key]);
		delete process.env[key];
	}
	try {
		await run();
	} finally {
		for (const [key, value] of prior) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	}
}

function manualActionResponder(requests: InteractionRequest[]) {
	return (req: InteractionRequest): Promise<InteractionResponse> => {
		requests.push(req);
		return Promise.resolve({
			request_id: req.request_id ?? "test_interaction",
			status: "success",
			type: "INTERACTION_RESPONSE",
		});
	};
}

test("ensureChatGptSession continues when the operator completes login during the unexpected-UI fallback", async () => {
	await withClearedStreamingEnv(async () => {
		const requests: InteractionRequest[] = [];
		// Session is inactive until the operator completes the manual step, then
		// active — modelling a Cloudflare challenge solved in the stream.
		let completedManualStep = false;

		const responder = (
			req: InteractionRequest,
		): Promise<InteractionResponse> => {
			requests.push(req);
			completedManualStep = true;
			return Promise.resolve({
				request_id: req.request_id ?? "test_interaction",
				status: "success",
				type: "INTERACTION_RESPONSE",
			});
		};

		const result = await ensureChatGptSession({
			context: makeContext(),
			credentials: CHATGPT_TEST_CREDENTIALS,
			page: makeChallengePage(() => completedManualStep),
			sendInteraction: responder,
		});

		assert.equal(result, true);
		assert.equal(requests.length, 1);
		assert.equal(requests[0]?.kind, "manual_action");
		// Owner-facing copy is the standardized sign-in handoff message
		// (repair-owner-action-handoff); the Cloudflare specifics now travel as
		// maintainer diagnostics, not owner interaction copy.
		assert.equal(
			requests[0]?.message,
			"Sign in to ChatGPT in the secure browser to continue.",
		);
	});
});

test("ensureChatGptSession fails only when login still has not happened after the manual step", async () => {
	await withClearedStreamingEnv(async () => {
		const requests: InteractionRequest[] = [];

		await assert.rejects(
			ensureChatGptSession({
				context: makeContext(),
				credentials: CHATGPT_TEST_CREDENTIALS,
				// Session never becomes active — operator dismissed without logging in.
				page: makeChallengePage(() => false),
				sendInteraction: manualActionResponder(requests),
			}),
			/chatgpt_login_unexpected_ui/u,
		);

		assert.equal(requests.length, 1);
		assert.equal(requests[0]?.kind, "manual_action");
	});
});

/**
 * The 2026-10-02 incident: the email selector resolved to an input that was
 * present but hidden. The old code counted it, called `fill`, timed out, and
 * the run said "refresh credentials". Now the shared wait records the state
 * at the deadline, nothing is filled, and the miss takes the unexpected-UI
 * path whose failure cites the recorded facts.
 */
function makeHiddenEmailPage(fills: string[]): Page {
	const hiddenEmail: Pick<
		Locator,
		"count" | "fill" | "first" | "isEnabled" | "isVisible" | "nth" | "waitFor"
	> = {
		count: (): Promise<number> => Promise.resolve(1),
		fill: (value: string): Promise<void> => {
			fills.push(value);
			return Promise.resolve();
		},
		first(): Locator {
			return hiddenEmail as Locator;
		},
		isEnabled: (): Promise<boolean> => Promise.resolve(true),
		isVisible: (): Promise<boolean> => Promise.resolve(false),
		nth(): Locator {
			return hiddenEmail as Locator;
		},
		waitFor: (): Promise<void> => Promise.reject(new Error("not visible")),
	};
	const page = makeChallengePage(() => false);
	const originalLocator = page.locator.bind(page);
	const fake: Pick<Page, "locator"> = {
		locator(selector: string): Locator {
			return selector.includes('input[type="email"]')
				? (hiddenEmail as Locator)
				: originalLocator(selector);
		},
	};
	return Object.assign(page, fake);
}

test("a hidden email input is recorded as an expectation mismatch, never filled", async () => {
	await withClearedStreamingEnv(async () => {
		const fills: string[] = [];
		let credentialSubmits = 0;
		const requests: InteractionRequest[] = [];
		const wire: ObservationMessage[] = [];
		setObservationSink(createWireObservationSink((m) => wire.push(m)));
		try {
			const failure = await ensureChatGptSession({
				context: makeContext(),
				credentials: CHATGPT_TEST_CREDENTIALS,
				onCredentialSubmit: () => {
					credentialSubmits += 1;
				},
				page: makeHiddenEmailPage(fills),
				sendInteraction: manualActionResponder(requests),
			}).then(
				(): unknown => undefined,
				(err: unknown): unknown => err,
			);

			assert.ok(failure instanceof Error);
			assert.match(failure.message, /^chatgpt_login_unexpected_ui$/u);
			assert.deepEqual(fills, [], "a hidden input must not be filled");
			// The fallback is owner sign-in in the browser; the stored password
			// is never submitted, automatically or otherwise.
			assert.equal(credentialSubmits, 0);
			assert.deepEqual(
				requests.map((r) => r.kind),
				["manual_action"],
			);
			assert.deepEqual(
				wire.map((m) => [m.id, m.fact, m.step]),
				[
					["o1", "element_expectation", CHATGPT_SIGN_IN_STEP],
					["o2", "wait_expired", CHATGPT_SIGN_IN_STEP],
				],
			);
			assert.deepEqual(wire[0]?.attrs, {
				expectation: CHATGPT_EMAIL_INPUT_EXPECTATION,
				states_seen: ["hidden"],
				final: "hidden",
			});
			assert.deepEqual(observationBasisOf(failure), ["o1", "o2"]);
		} finally {
			setObservationSink(undefined);
		}
	});
});

test("Spanish sign-in follows structural controls and confirms the session endpoint", async () => {
	const { chromium } = await import("playwright");
	const browser = await chromium.launch({ headless: true });
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		let signedIn = false;
		let confirmationProbes = 0;
		await context.route("**/*", async (route) => {
			const url = new URL(route.request().url());
			if (url.pathname === "/api/auth/session") {
				if (signedIn) confirmationProbes += 1;
				await route.fulfill({
					json: confirmationProbes >= 2 ? { user: { id: "fixture" } } : {},
				});
				return;
			}
			await route.fulfill({
				contentType: "text/html",
				body: `<html lang="es"><body>
			<button data-testid="login-button" onclick="document.querySelector('#email').hidden=false;this.remove()">Iniciar sesión</button>
			<form id="email" hidden onsubmit="event.preventDefault();this.hidden=true;document.querySelector('#method').hidden=false">
			<input type="email"><button type="submit">Continuar</button></form>
			<form id="method" hidden onsubmit="event.preventDefault();this.hidden=true;document.querySelector('#password').hidden=false">
			<button name="intent" value="password" type="submit">Continuar con contraseña</button></form>
			<form id="password" hidden action="/complete"><input type="password"><button type="submit">Continuar</button></form>
			</body></html>`,
			});
		});
		await context.route("**/complete*", async (route) => {
			signedIn = true;
			await route.fulfill({
				contentType: "text/html",
				body: "<html lang='es'><nav>Inicio</nav>Bienvenido</html>",
			});
		});
		page.waitForTimeout = () => Promise.resolve();
		assert.equal(
			await ensureChatGptSession({
				allowInteractiveAuthRepair: true,
				context,
				credentials: CHATGPT_TEST_CREDENTIALS,
				page,
				sendInteraction: () =>
					Promise.reject(new Error("Unexpected manual fallback")),
			}),
			true,
		);
		assert.equal(signedIn, true);
		assert.ok(
			confirmationProbes >= 2,
			"a nav must not replace session confirmation",
		);
	} finally {
		await browser.close();
	}
});
