// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { type BrowserContext, chromium, type Page } from "playwright";
import { normalizeAmazonTerminalError } from "../../../../connectors/amazon/index.ts";
import { normalizeUsaaTerminalError } from "../../../../connectors/usaa/index.ts";
import { composeNormalizedTerminalError } from "../connector-runtime.ts";
import {
	DEFAULT_RETRYABLE_PATTERN,
	type EnsureSessionArgs,
	establishSession,
} from "../session-establish.ts";
import { TerminalError, type TerminalErrorDetails } from "../terminal-error.ts";
import { ensureAmazonSession } from "./amazon.ts";
import { ensureChaseSession } from "./chase.ts";
import { hideTypedValues, withoutTypedValues } from "./typed-values.ts";

const SECRET = 'not-real-Pa55"w0rd';
const WAITING = `  - waiting for locator('input[name="password"]')`;
const FILL_FAILURE = `locator.fill: Timeout 30000ms exceeded.
Call log:
${WAITING}
    - locator resolved to <input readonly type="password" value="${SECRET}"/>
    - fill("${SECRET}")
  - attempting fill action
`;

async function thrownBy(run: () => Promise<unknown>): Promise<unknown> {
	try {
		await run();
	} catch (error) {
		return error;
	}
	throw new Error("expected a failure");
}

const cleaned = (failure: () => Promise<unknown>): Promise<unknown> =>
	thrownBy(hideTypedValues(failure));

test("keeps the first line and the awaited locator of a failed fill", () => {
	assert.equal(
		withoutTypedValues(`x_session_failed: ${FILL_FAILURE}`),
		`x_session_failed: locator.fill: Timeout 30000ms exceeded.\nCall log:\n${WAITING}`,
	);
});

test("drops the whole call log once its lines were collapsed into one", () => {
	assert.equal(
		withoutTypedValues(FILL_FAILURE.replace(/\s+/gu, " ")),
		"locator.fill: Timeout 30000ms exceeded.",
	);
});

test("leaves text without a Playwright failure alone", () => {
	const text = "amazon_login_unexpected_ui: page.goto: net::ERR_FAILED";
	assert.equal(withoutTypedValues(text), text);
});

test("cleans a nested cause, the stack and Playwright's log, and keeps the error's class", async () => {
	const inner = Object.assign(new Error(FILL_FAILURE), {
		log: [`    - fill("${SECRET}")`],
	});
	const outer = new TerminalError(`chase_login_failed: ${FILL_FAILURE}`, {
		cause: new Error("wrapped", { cause: inner }),
		retryable: true,
	});
	const error = await cleaned(() => Promise.reject(outer));
	assert.equal(error, outer);
	assert.ok(outer.retryable);
	assert.match(outer.stack ?? "", /\n\s+at /u);
	assert.equal(inspect(error, { depth: 10 }).includes(SECRET), false);
	assert.equal(inner.message.includes(SECRET), false);
});

test("USAA's unexpected sign-in page stop still reads the awaited field", () => {
	const message = withoutTypedValues(
		`usaa_session_failed: page.waitForSelector: Timeout 20000ms exceeded.
Call log:
  - waiting for locator('input[name="memberId"]') to be visible
    5 × locator resolved to hidden <input name="memberId" value="${SECRET}"/>
`,
	);
	const failure = { message, retryable: true };
	assert.equal(normalizeUsaaTerminalError(failure), failure);
	assert.match(message, /memberId/u);
	assert.equal(message.includes(SECRET), false);
});

const SIGN_IN_PAGE = `<form name="signIn" onsubmit="return false">
	<input name="username" id="ap_email">
	<input name="password" type="password" id="ap_password" readonly>
	<button type="submit">Sign in</button>
</form>`;

async function withPage(
	run: (page: Page, context: BrowserContext) => Promise<void>,
): Promise<void> {
	const browser = await chromium.launch({ headless: true });
	try {
		const context = await browser.newContext();
		await context.route("**/*", (route) =>
			route.fulfill({ body: SIGN_IN_PAGE, contentType: "text/html" }),
		);
		const page = await context.newPage();
		page.setDefaultTimeout(400);
		await run(page, context);
	} finally {
		await browser.close();
	}
}

test("no real Playwright failure quotes a typed value", async () => {
	await withPage(async (page) => {
		const field = page.locator("input");
		const show = (body: string) => page.setContent(body);
		const value = SECRET.replace('"', "&quot;");

		await show('<input readonly type="password">');
		const failures = [
			await cleaned(() => field.fill(SECRET)),
			await cleaned(() => page.keyboard.press(SECRET)),
			await cleaned(() => field.press(SECRET)),
		];
		await show(`<input value="${value}"><input value="${value}">`);
		failures.push(await cleaned(() => field.fill(SECRET)));
		await show(
			`<input value="${value}"><div id="captcha" style="position:fixed;inset:0">x</div>`,
		);
		const covered = await cleaned(() => field.click());
		failures.push(
			covered,
			await cleaned(() => field.waitFor({ state: "hidden" })),
		);

		for (const error of failures) {
			assert.ok(error instanceof Error);
			assert.match(error.message, /^(?:locator|keyboard)\.\w+: \S/u);
			assert.equal(inspect(error).includes("not-real"), false, error.message);
		}
		// Stop rules that look for a captcha find it in this line.
		assert.match(String(covered), /captcha.* intercepts pointer events/u);
	});
});

const unused = () => Promise.reject(new Error("not reached"));

async function signInFailure(
	name: string,
	ensure: (args: EnsureSessionArgs) => Promise<unknown>,
	normalizeTerminalError: (
		error: TerminalErrorDetails,
	) => TerminalErrorDetails = (error) => error,
): Promise<{ done: TerminalErrorDetails; error: unknown }> {
	let error: unknown;
	await withPage(async (page, context) => {
		error = await thrownBy(() =>
			establishSession(
				{
					ensureSession: async (args) => {
						await ensure(args);
					},
					probeSession: undefined,
				},
				{
					assist: unused,
					capture: null,
					checkpoint: () => Promise.resolve(),
					completeAssistance: unused,
					context,
					credentials: {
						[`${name.toUpperCase()}_PASSWORD`]: SECRET,
						[`${name.toUpperCase()}_USERNAME`]: "owner",
					},
					name,
					page,
					progress: () => Promise.resolve(),
					retryablePattern: DEFAULT_RETRYABLE_PATTERN,
					sendInteraction: unused,
				},
			),
		);
	});
	assert.ok(error instanceof TerminalError);
	return {
		done: composeNormalizedTerminalError({
			code: error.code,
			message: error.message,
			normalizeTerminalError,
			retryable: error.retryable,
		}),
		error,
	};
}

test("a password box that stops responding does not put the password in DONE", async () => {
	const failures = [
		// No Amazon stop rule matches a field timeout, so it reaches DONE as is.
		await signInFailure(
			"amazon",
			ensureAmazonSession,
			normalizeAmazonTerminalError,
		),
		// Chase has no stop rules at all.
		await signInFailure("chase", ensureChaseSession),
	];
	for (const { done, error } of failures) {
		assert.match(
			done.message,
			/_session_failed: locator\.fill: Timeout 400ms/u,
		);
		assert.equal(done.retryable, true);
		assert.equal(done.message.includes(SECRET), false, done.message);
		assert.equal(inspect(error, { depth: 10 }).includes("not-real"), false);
	}
});

const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const REPO_ROOT = join(PACKAGE_ROOT, "../..");
const TYPES_TEXT =
	/\.(?:pressSequentially|insertText)\(|keyboard\s*\.type\(|(?<!\bArray(?:<\w+>)?\(\d+\)\s*)\.fill\(/u;
/** Type only a statement's date range. */
const TYPES_NO_SECRET = [
	"connectors/chase/index.ts",
	"connectors/usaa/index.ts",
];

test("every connector file that types into a page hides typed values", () => {
	const unguarded = [join(REPO_ROOT, "connectors"), join(PACKAGE_ROOT, "src")]
		.flatMap((root) =>
			readdirSync(root, { recursive: true, withFileTypes: true }),
		)
		.filter(
			(entry) =>
				entry.isFile() &&
				entry.name.endsWith(".ts") &&
				!entry.name.endsWith(".test.ts"),
		)
		.map((entry) => join(entry.parentPath, entry.name))
		.filter((path) => {
			const code = readFileSync(path, "utf8").replace(
				/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gmu,
				"",
			);
			return TYPES_TEXT.test(code) && !code.includes("= hideTypedValues(");
		})
		.map((path) => relative(REPO_ROOT, path))
		.sort();
	assert.deepEqual(unguarded, TYPES_NO_SECRET);
});
