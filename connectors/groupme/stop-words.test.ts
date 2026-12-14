// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A stopped GroupMe sync gives DataConnect a reason it knows (a recovery
 * hint) and at most one plain sentence. The raw message, with its codes and
 * `key=value` tokens, is technical detail in the run log.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { setConnectorDiagnosticSink } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import { isOnePlainSentence } from "../../packages/polyfill-connectors/src/plain-stop.ts";
import type { TerminalErrorDetails } from "../../packages/polyfill-connectors/src/terminal-error.ts";
import { normalizeGroupMeTerminalError } from "./index.ts";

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
		name: "a 401 asks for a new token",
		failure: {
			message: "groupme_auth_failed",
			retryable: false,
			code: "groupme_auth_failed",
			recovery_hint: "refresh_credentials",
		},
		hint: "refresh_credentials",
		sentence: "GroupMe did not accept the access token, so add a new one.",
		retryable: false,
		code: "groupme_auth_failed",
	},
	{
		name: "a 403 asks the person to check access",
		failure: {
			message: "groupme_auth_failed",
			retryable: false,
			code: "groupme_auth_failed",
			recovery_hint: "manual_action_required",
		},
		hint: "manual_action_required",
		sentence: "GroupMe refused this request, so check your GroupMe access.",
		retryable: false,
		code: "groupme_auth_failed",
	},
	{
		name: "a server error is tried again",
		failure: {
			message: "groupme_http_503: upstream",
			retryable: true,
		},
		hint: "retry_by_runtime",
		sentence: "GroupMe did not respond, and the next sync will try again.",
		retryable: true,
	},
	{
		name: "a message with no timestamp needs a connector update",
		failure: {
			message: "groupme_missing_timestamp: group 1",
			retryable: false,
		},
		hint: "retry_on_connector_upgrade",
		sentence: "GroupMe sent an answer this connector cannot read.",
		retryable: false,
	},
	{
		name: "a walk that stalls at the same place needs a connector update",
		failure: {
			message:
				"groupme: group 1 forward walk made no progress at cursor 9 — refusing to loop",
			retryable: true,
		},
		hint: "retry_on_connector_upgrade",
		sentence:
			"GroupMe returned the same messages again, so this connector needs an update.",
		retryable: true,
	},
];

for (const c of CASES) {
	test(`GroupMe: ${c.name}`, () => {
		const lines: string[] = [];
		setConnectorDiagnosticSink((line) => {
			lines.push(line);
		});
		let result: TerminalErrorDetails;
		try {
			result = normalizeGroupMeTerminalError(c.failure);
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

test("GroupMe: a failure no rule names passes through unchanged", () => {
	const failure: TerminalErrorDetails = {
		message: "a stop nobody has named yet",
		retryable: false,
	};
	assert.deepEqual(normalizeGroupMeTerminalError(failure), failure);
});
