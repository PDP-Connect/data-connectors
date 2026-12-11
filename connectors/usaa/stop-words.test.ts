// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A stopped USAA sync gives DataConnect a reason it knows (a recovery
 * hint) and at most one plain sentence. The raw message, with its codes and
 * `key=value` tokens, is technical detail in the run log.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { setConnectorDiagnosticSink } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import { isOnePlainSentence } from "../../packages/polyfill-connectors/src/plain-stop.ts";
import type { TerminalErrorDetails } from "../../packages/polyfill-connectors/src/terminal-error.ts";
import { normalizeUsaaTerminalError } from "./index.ts";

interface Case {
	readonly name: string;
	readonly failure: TerminalErrorDetails;
	readonly hint: string;
	readonly sentence: string;
	readonly retryable: boolean;
	readonly code?: string;
	/** A token from the raw message that must reach the run log. */
	readonly logged?: string;
}

const CASES: readonly Case[] = [
	{
		name: "a stall that USAA's page blamed on its own system is tried again, with the guess in the run log",
		failure: {
			message:
				"usaa_session_failed: USAA login stalled after Next click (inputs=[] body-preview=We are unable to complete your request source_unavailable_login_action=recovered); manual action did not establish a session",
			retryable: true,
		},
		hint: "retry_by_runtime",
		sentence: "USAA's site was unavailable, and the next sync will try again.",
		retryable: true,
		logged: "source_unavailable_login_action=recovered",
	},
	{
		name: "a stalled sign-in with no source-unavailable marker asks for a new sign-in",
		failure: {
			message:
				"usaa_session_failed: USAA login stalled after Next click (inputs=[] body-preview=Log on); manual action did not establish a session",
			retryable: true,
		},
		hint: "refresh_credentials",
		sentence: "Sign in to USAA again.",
		retryable: true,
	},
	{
		name: "a sign-in that finished with no dashboard asks for a new sign-in",
		failure: {
			message:
				"usaa_session_failed: USAA login completed but no verified authenticated dashboard session was detected (classification=password_field_missing)",
			retryable: false,
		},
		hint: "refresh_credentials",
		sentence: "Sign in to USAA again.",
		retryable: false,
	},
	{
		name: "a manual sign-in that did not take asks for a new sign-in",
		failure: {
			message:
				"usaa_session_failed: USAA manual login did not establish a session",
			retryable: false,
		},
		hint: "refresh_credentials",
		sentence: "Sign in to USAA again.",
		retryable: false,
	},
	{
		name: "a session that ended mid-run asks for a new sign-in",
		failure: {
			message:
				"usaa session expired mid-run; re-run with fresh auth to complete",
			retryable: false,
		},
		hint: "refresh_credentials",
		sentence: "Sign in to USAA again.",
		retryable: false,
	},
	{
		name: "a missing code answer is a step for the person",
		failure: {
			message: "usaa_session_failed: USAA OTP not provided",
			retryable: false,
		},
		hint: "manual_action_required",
		sentence: "Enter the security code USAA sent to your phone.",
		retryable: false,
	},
	{
		name: "a code chooser that cannot be found is a step for the person",
		failure: {
			message:
				"usaa_session_failed: usaa_text_code_choice_not_found: page text matched but no usable delivery control was present",
			retryable: false,
		},
		hint: "manual_action_required",
		sentence:
			"Choose how to receive your USAA security code in the secure browser.",
		retryable: false,
	},
];

for (const c of CASES) {
	test(`USAA: ${c.name}`, () => {
		const lines: string[] = [];
		setConnectorDiagnosticSink((line) => {
			lines.push(line);
		});
		let result: TerminalErrorDetails;
		try {
			result = normalizeUsaaTerminalError(c.failure);
		} finally {
			setConnectorDiagnosticSink(undefined);
		}
		assert.equal(result.recovery_hint, c.hint);
		assert.equal(result.message, c.sentence);
		assert.equal(result.retryable, c.retryable);
		assert.equal(result.code, c.code);
		assert.ok(isOnePlainSentence(result.message), result.message);
		if (c.logged !== undefined) {
			assert.ok(
				lines.join("\n").includes(c.logged),
				`the run log keeps ${c.logged}`,
			);
		}
	});
}

test("USAA: a failure no rule names passes through unchanged", () => {
	const failure: TerminalErrorDetails = {
		message: "a stop nobody has named yet",
		retryable: false,
	};
	assert.deepEqual(normalizeUsaaTerminalError(failure), failure);
});

test("USAA: a first sign-in field that never showed keeps the shape DataConnect words as its own cause", () => {
	const failure: TerminalErrorDetails = {
		message:
			"usaa_session_failed: page.waitForSelector: Timeout 20000ms exceeded.\nCall log:\n  - waiting for locator('input[name=\"memberId\"]') to be visible",
		retryable: true,
	};
	assert.deepEqual(normalizeUsaaTerminalError(failure), failure);
});
