// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A stopped Jellyfin sync gives DataConnect a reason it knows (a recovery
 * hint) and at most one plain sentence. The raw message, with its codes and
 * `key=value` tokens, is technical detail in the run log.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { setConnectorDiagnosticSink } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import { isOnePlainSentence } from "../../packages/polyfill-connectors/src/plain-stop.ts";
import type { TerminalErrorDetails } from "../../packages/polyfill-connectors/src/terminal-error.ts";
import { normalizeJellyfinTerminalError } from "./index.ts";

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
		name: "a rejected sign-in asks for a new sign-in",
		failure: {
			message: "jellyfin_auth_failed",
			retryable: false,
			code: "jellyfin_auth_failed",
			recovery_hint: "refresh_credentials",
		},
		hint: "refresh_credentials",
		sentence: "Jellyfin did not accept the sign-in, so sign in again.",
		retryable: false,
		code: "jellyfin_auth_failed",
	},
	{
		name: "the session wrapper keeps the cause inside it",
		failure: {
			message: "jellyfin_session_failed: jellyfin_auth_failed",
			retryable: false,
			code: "jellyfin_session_failed",
			recovery_hint: "refresh_credentials",
		},
		hint: "refresh_credentials",
		sentence: "Jellyfin did not accept the sign-in, so sign in again.",
		retryable: false,
		code: "jellyfin_session_failed",
	},
	{
		name: "missing sign-in details are a step for the person",
		failure: {
			message: "jellyfin_missing_credentials",
			retryable: false,
		},
		hint: "manual_action_required",
		sentence:
			"Check the Jellyfin server address and sign-in on this connection.",
		retryable: false,
	},
	{
		name: "an unreadable response is tried again",
		failure: {
			message:
				"jellyfin_malformed_response: Jellyfin returned an unreadable response",
			retryable: true,
			code: "jellyfin_malformed_response",
		},
		hint: "retry_by_runtime",
		sentence: "Jellyfin did not respond, and the next sync will try again.",
		retryable: true,
		code: "jellyfin_malformed_response",
	},
	{
		name: "a pagination that stops advancing needs a connector update",
		failure: {
			message: "jellyfin_pagination_non_advancing: library abc page 3",
			retryable: false,
		},
		hint: "retry_on_connector_upgrade",
		sentence: "Jellyfin sent an answer this connector cannot read.",
		retryable: false,
	},
];

for (const c of CASES) {
	test(`Jellyfin: ${c.name}`, () => {
		const lines: string[] = [];
		setConnectorDiagnosticSink((line) => {
			lines.push(line);
		});
		let result: TerminalErrorDetails;
		try {
			result = normalizeJellyfinTerminalError(c.failure);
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

test("Jellyfin: a failure no rule names passes through unchanged", () => {
	const failure: TerminalErrorDetails = {
		message: "a stop nobody has named yet",
		retryable: false,
	};
	assert.deepEqual(normalizeJellyfinTerminalError(failure), failure);
});

test("Jellyfin: a stop that cannot be retried is not promised a retry", () => {
	for (const message of ["jellyfin_http_503: upstream"]) {
		const failure: TerminalErrorDetails = { message, retryable: false };
		const result = normalizeJellyfinTerminalError(failure);
		assert.notEqual(result.recovery_hint, "retry_by_runtime", message);
	}
});
