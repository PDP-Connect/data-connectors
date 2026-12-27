// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A stopped Gmail sync gives DataConnect a reason it knows (a recovery
 * hint) and at most one plain sentence. The raw message, with its codes and
 * `key=value` tokens, is technical detail in the run log.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { setConnectorDiagnosticSink } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import { isOnePlainSentence } from "../../packages/polyfill-connectors/src/plain-stop.ts";
import type { TerminalErrorDetails } from "../../packages/polyfill-connectors/src/terminal-error.ts";
import { isRetryableStop } from "./imap-error-classification.ts";
import { normalizeGmailTerminalError } from "./index.ts";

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
		name: "a missing app password asks to enter it",
		failure: {
			message: "no Gmail app password provided",
			retryable: false,
		},
		hint: "refresh_credentials",
		sentence: "Enter your Gmail address and app password.",
		retryable: false,
	},
	{
		name: "a cancelled credentials prompt asks to enter them",
		failure: {
			message: "Gmail_credentials_missing",
			retryable: false,
		},
		hint: "refresh_credentials",
		sentence: "Enter your Gmail address and app password.",
		retryable: false,
	},
	{
		name: "a rejected app password asks for a new one",
		failure: {
			message:
				"Command failed: [AUTHENTICATIONFAILED] Invalid credentials (Failure)",
			retryable: false,
		},
		hint: "refresh_credentials",
		sentence: "Gmail did not accept the app password, so add a new one.",
		retryable: false,
		logged: "AUTHENTICATIONFAILED",
	},
	{
		name: "IMAP switched off is a step for the person",
		failure: {
			message:
				"Command failed: [ALERT] IMAP access is disabled for your domain",
			retryable: false,
		},
		hint: "manual_action_required",
		sentence: "Turn on IMAP access in your Gmail settings.",
		retryable: false,
	},
	{
		name: "a missing All Mail folder is a step for the person",
		failure: {
			message:
				"could not find [Gmail]/All Mail mailbox; is this a Gmail account?",
			retryable: false,
		},
		hint: "manual_action_required",
		sentence: "Show All Mail in your Gmail IMAP folder settings.",
		retryable: false,
	},
	{
		name: "a throttled login that can be retried is tried again",
		failure: {
			message: "Command failed: [THROTTLED] Too many login attempts",
			retryable: true,
		},
		hint: "retry_by_runtime",
		sentence:
			"Gmail asked DataConnect to slow down, and the next sync will try again.",
		retryable: true,
	},
	{
		name: "a dropped connection is tried again",
		failure: {
			message: "read ECONNRESET",
			retryable: true,
		},
		hint: "retry_by_runtime",
		sentence: "Gmail did not respond, and the next sync will try again.",
		retryable: true,
	},
];

for (const c of CASES) {
	test(`Gmail: ${c.name}`, () => {
		const lines: string[] = [];
		setConnectorDiagnosticSink((line) => {
			lines.push(line);
		});
		let result: TerminalErrorDetails;
		try {
			result = normalizeGmailTerminalError(c.failure);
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

test("Gmail: a throttled login that cannot be retried is not promised a retry", () => {
	const failure: TerminalErrorDetails = {
		message: "Command failed: [THROTTLED] Too many login attempts",
		retryable: false,
	};
	assert.deepEqual(normalizeGmailTerminalError(failure), failure);
});

test("Gmail: a failure no rule names passes through unchanged", () => {
	const failure: TerminalErrorDetails = {
		message: "a stop nobody has named yet",
		retryable: false,
	};
	assert.deepEqual(normalizeGmailTerminalError(failure), failure);
});

test("a refused mail search is asked again at the next sync, in plain words", () => {
	setConnectorDiagnosticSink((): undefined => undefined);
	try {
		for (const name of ["metadata", "catchup", "thread", "deleted_mail"]) {
			const refused = new Error(`gmail_${name}_search_failed`);
			const stop = normalizeGmailTerminalError({
				message: refused.message,
				retryable: isRetryableStop(refused),
			});
			assert.equal(stop.recovery_hint, "retry_by_runtime", name);
			assert.equal(stop.retryable, true, name);
			assert.ok(isOnePlainSentence(stop.message), stop.message);
			assert.match(stop.message, /refused a mail search/, name);
		}
	} finally {
		setConnectorDiagnosticSink(undefined);
	}
	assert.equal(isRetryableStop(new Error("Invalid credentials")), false);
});
