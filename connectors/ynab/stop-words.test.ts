// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A stopped YNAB sync gives DataConnect a reason it knows (a recovery
 * hint) and at most one plain sentence. The raw message, with its codes and
 * `key=value` tokens, is technical detail in the run log.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { setConnectorDiagnosticSink } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import { isOnePlainSentence } from "../../packages/polyfill-connectors/src/plain-stop.ts";
import type { TerminalErrorDetails } from "../../packages/polyfill-connectors/src/terminal-error.ts";
import { normalizeYnabTerminalError } from "./index.ts";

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
		name: "the owner's timeout is tried again",
		failure: {
			message:
				"HTTP request failed after retry budget was exhausted: fetch failed: Connect Timeout Error [endpoint /budgets]",
			retryable: true,
		},
		hint: "retry_by_runtime",
		sentence: "YNAB did not respond, and the next sync will try again.",
		retryable: true,
		logged: "Connect Timeout Error",
	},
	{
		name: "a rejected token asks for a new token",
		failure: {
			message: "ynab_auth_failed",
			retryable: false,
		},
		hint: "refresh_credentials",
		sentence: "YNAB did not accept the access token, so add a new one.",
		retryable: false,
	},
	{
		name: "a refused request asks the person to check the account",
		failure: {
			message: "ynab_http_403 [endpoint /budgets]: forbidden",
			retryable: false,
		},
		hint: "manual_action_required",
		sentence:
			"YNAB refused this request, so check your YNAB account and access token.",
		retryable: false,
	},
	{
		name: "a rate limit is tried again",
		failure: {
			message: "ynab_rate_limited",
			retryable: true,
		},
		hint: "retry_by_runtime",
		sentence:
			"YNAB asked DataConnect to slow down, and the next sync will try again.",
		retryable: true,
	},
	{
		name: "a malformed answer needs a connector update",
		failure: {
			message: "ynab_response_malformed: data must be an object",
			retryable: false,
		},
		hint: "retry_on_connector_upgrade",
		sentence: "YNAB sent an answer this connector cannot read.",
		retryable: false,
	},
];

for (const c of CASES) {
	test(`YNAB: ${c.name}`, () => {
		const lines: string[] = [];
		setConnectorDiagnosticSink((line) => {
			lines.push(line);
		});
		let result: TerminalErrorDetails;
		try {
			result = normalizeYnabTerminalError(c.failure);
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

test("YNAB: a failure no rule names passes through unchanged", () => {
	const failure: TerminalErrorDetails = {
		message: "a stop nobody has named yet",
		retryable: false,
	};
	assert.deepEqual(normalizeYnabTerminalError(failure), failure);
});
