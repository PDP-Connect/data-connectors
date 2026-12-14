// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { setConnectorDiagnosticSink } from "./connector-diagnostic.ts";
import { isOnePlainSentence, plainStops } from "./plain-stop.ts";
import { connectorReasonDisplayMessages } from "./reason-display-messages.ts";

/** The connectors whose stop words this change brings under the rule. */
const SCOPED_CONNECTORS = [
	"amazon",
	"apple-contacts",
	"chatgpt",
	"gmail",
	"groupme",
	"jellyfin",
	"notion",
	"reddit",
	"steam",
	"usaa",
	"ynab",
] as const;

test("isOnePlainSentence accepts one actionable sentence", () => {
	assert.equal(isOnePlainSentence("Sign in to USAA again."), true);
	assert.equal(
		isOnePlainSentence("Approve the sign-in request in the ChatGPT app."),
		true,
	);
	assert.equal(isOnePlainSentence("Sign in again"), true);
});

test("isOnePlainSentence refuses a second sentence, codes, tokens, links and variable names", () => {
	for (const text of [
		"",
		"USAA could not finish sign-in. The import resumes when sign-in succeeds.",
		"source_unavailable_login_action=recovered",
		"Sign in again. source_unavailable_login_action=recovered.",
		"amazon_empty_list_page_source_auth_or_challenge",
		"Set PDPP_BROWSER_HEADLESS to finish sign-in.",
		"Open https://www.usaa.com to sign in.",
		"Sign in; then continue.",
		"Sign in\nthen continue.",
		"HTTP request failed after retry budget was exhausted: key=value",
	]) {
		assert.equal(isOnePlainSentence(text), false, JSON.stringify(text));
	}
});

test("plainStops gives the first matching rule's hint and sentence and logs the raw text", () => {
	const lines: string[] = [];
	setConnectorDiagnosticSink((line) => {
		lines.push(line);
	});
	try {
		const normalize = plainStops("demo", [
			{
				hint: "refresh_credentials",
				match: /demo_auth_failed/,
				sentence: "Sign in to Demo again.",
			},
			{
				hint: "retry_by_runtime",
				match: /[\s\S]*/u,
				sentence: "Demo did not respond.",
			},
		]);
		const result = normalize({
			code: "demo_code",
			message:
				"demo_auth_failed: see https://demo.example/path user@demo.example",
			retryable: true,
		});
		assert.deepEqual(result, {
			code: "demo_code",
			message: "Sign in to Demo again.",
			recovery_hint: "refresh_credentials",
			retryable: true,
		});
		const log = lines.join("\n");
		assert.match(log, /\[demo-diagnostic\] stopped/u);
		assert.match(log, /demo_auth_failed/u);
		assert.doesNotMatch(log, /demo\.example/u);
	} finally {
		setConnectorDiagnosticSink(undefined);
	}
});

test("plainStops keeps a value Playwright was typing out of the run log, whatever the scrubber", () => {
	for (const options of [{}, { scrub: (message: string) => message }]) {
		const lines: string[] = [];
		setConnectorDiagnosticSink((line) => {
			lines.push(line);
		});
		try {
			plainStops(
				"demo",
				[
					{
						hint: "retry_on_connector_upgrade",
						match: /[\s\S]*/u,
						sentence: "Demo needs an update.",
					},
				],
				options,
			)({
				message:
					"locator.fill: Timeout 30000ms exceeded.\nCall log:\n  - waiting for locator('#pw')\n  - fill(\"typed-secret\")",
				retryable: true,
			});
		} finally {
			setConnectorDiagnosticSink(undefined);
		}
		const log = lines.join("\n");
		assert.match(log, /Timeout 30000ms exceeded/u);
		assert.doesNotMatch(log, /typed-secret/u);
	}
});

test("plainStops reads a hint the failure already carries, and a retry claim, when a rule asks", () => {
	const normalize = plainStops("demo", [
		{
			hint: "manual_action_required",
			match: /hint=manual_action_required/,
			sentence: "Check your Demo access.",
		},
		{
			hint: "retry_by_runtime",
			match: /[\s\S]*/u,
			sentence: "Demo did not respond.",
			whenRetryable: true,
		},
	]);
	assert.equal(
		normalize({
			message: "demo_forbidden",
			recovery_hint: { action: "manual_action_required", retryable: false },
			retryable: false,
		}).message,
		"Check your Demo access.",
	);
	assert.equal(
		normalize({ message: "boom", retryable: true }).recovery_hint,
		"retry_by_runtime",
	);
	const unretryable = { message: "boom", retryable: false };
	assert.deepEqual(normalize(unretryable), unretryable);
});

test("every reason a scoped connector can show a person is one plain sentence", () => {
	const all = connectorReasonDisplayMessages();
	for (const key of SCOPED_CONNECTORS) {
		// A manifest with no `reason_display_messages` has no copy to check.
		for (const [reason, text] of Object.entries(all[key] ?? {})) {
			assert.equal(
				isOnePlainSentence(/[.!?]$/u.test(text) ? text : `${text}.`),
				true,
				`${key}.${reason}: ${text}`,
			);
		}
	}
});

test("plainStops never pairs retry_by_runtime with a failure that cannot be retried", () => {
	const normalize = plainStops("demo", [
		{
			hint: "retry_by_runtime",
			match: /demo_flaky/,
			retryable: true,
			sentence: "Demo did not respond, and the next sync will try again.",
		},
		{
			hint: "retry_on_connector_upgrade",
			match: /demo_flaky/,
			sentence: "Demo sent an answer this connector cannot read.",
			whenRetryable: false,
		},
	]);
	const final = normalize({ message: "demo_flaky", retryable: false });
	assert.equal(final.recovery_hint, "retry_on_connector_upgrade");
	assert.equal(final.retryable, false);
	const retried = normalize({ message: "demo_flaky", retryable: true });
	assert.equal(retried.recovery_hint, "retry_by_runtime");
	assert.equal(retried.retryable, true);
	const lone = plainStops("demo", [
		{
			hint: "retry_by_runtime",
			match: /demo_flaky/,
			sentence: "Demo did not respond, and the next sync will try again.",
		},
	]);
	const failure = { message: "demo_flaky", retryable: false };
	assert.deepEqual(lone(failure), failure);
});
