// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A stopped Notion sync gives DataConnect a reason it knows (a recovery
 * hint) and at most one plain sentence. The raw message, with its codes and
 * `key=value` tokens, is technical detail in the run log.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { setConnectorDiagnosticSink } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import { isOnePlainSentence } from "../../packages/polyfill-connectors/src/plain-stop.ts";
import type { TerminalErrorDetails } from "../../packages/polyfill-connectors/src/terminal-error.ts";
import { normalizeNotionTerminalError } from "./stop-words.ts";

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
		name: "a rejected token asks for a new token",
		failure: {
			message: "notion_auth_failed",
			retryable: false,
		},
		hint: "refresh_credentials",
		sentence: "Notion did not accept the integration token, so add a new one.",
		retryable: false,
	},
	{
		name: "a refused request asks the person to check sharing",
		failure: {
			message: "notion_http_403: restricted_resource",
			retryable: false,
		},
		hint: "manual_action_required",
		sentence:
			"Notion refused this request, so check that the integration is shared with your pages.",
		retryable: false,
	},
	{
		name: "a rate limit is tried again",
		failure: {
			message: "notion_rate_limited",
			retryable: true,
		},
		hint: "retry_by_runtime",
		sentence: "Notion did not respond, and the next sync will try again.",
		retryable: true,
	},
	{
		name: "an exhausted temporary server response tells the person the next sync will retry",
		failure: {
			message: "notion_http_503: Service unavailable",
			retryable: true,
		},
		hint: "retry_by_runtime",
		sentence: "Notion did not respond, and the next sync will try again.",
		retryable: true,
		logged: "notion_http_503",
	},
	{
		name: "a contradictory page list needs a connector update",
		failure: {
			message: "notion_pagination_contradiction",
			retryable: false,
		},
		hint: "retry_on_connector_upgrade",
		sentence: "Notion sent an answer this connector cannot read.",
		retryable: false,
	},
];

for (const c of CASES) {
	test(`Notion: ${c.name}`, () => {
		const lines: string[] = [];
		setConnectorDiagnosticSink((line) => {
			lines.push(line);
		});
		let result: TerminalErrorDetails;
		try {
			result = normalizeNotionTerminalError(c.failure);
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

test("Notion: a failure no rule names passes through unchanged", () => {
	const failure: TerminalErrorDetails = {
		message: "a stop nobody has named yet",
		retryable: false,
	};
	assert.deepEqual(normalizeNotionTerminalError(failure), failure);
});

test("Notion: a stop that cannot be retried is not promised a retry", () => {
	for (const message of ["notion_http_502", "read ETIMEDOUT"]) {
		const failure: TerminalErrorDetails = { message, retryable: false };
		const result = normalizeNotionTerminalError(failure);
		assert.notEqual(result.recovery_hint, "retry_by_runtime", message);
	}
});
