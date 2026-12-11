// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A stopped Steam sync gives DataConnect a reason it knows (a recovery
 * hint) and at most one plain sentence. The raw message, with its codes and
 * `key=value` tokens, is technical detail in the run log.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { setConnectorDiagnosticSink } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import { isOnePlainSentence } from "../../packages/polyfill-connectors/src/plain-stop.ts";
import type { TerminalErrorDetails } from "../../packages/polyfill-connectors/src/terminal-error.ts";
import { normalizeSteamTerminalError } from "./index.ts";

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
		name: "a rejected key asks for a new key",
		failure: {
			message: "steam_auth_failed",
			retryable: false,
		},
		hint: "refresh_credentials",
		sentence: "Steam did not accept the API key, so add a new one.",
		retryable: false,
	},
	{
		name: "a forbidden answer asks the person to check key and visibility",
		failure: {
			message: "steam_forbidden_auth_or_visibility",
			retryable: false,
		},
		hint: "manual_action_required",
		sentence:
			"Steam refused this request, so check the API key and that your game details are public.",
		retryable: false,
	},
	{
		name: "an unfinished setup asks for the Steam identity",
		failure: {
			message:
				"steam_setup_incomplete: no Steam identity is on file for this connection yet",
			retryable: false,
		},
		hint: "manual_action_required",
		sentence: "Enter a SteamID64 or custom Steam profile name.",
		retryable: false,
	},
	{
		name: "a rate limit is tried again",
		failure: {
			message: "steam_rate_limited",
			retryable: true,
		},
		hint: "retry_by_runtime",
		sentence: "Steam did not respond, and the next sync will try again.",
		retryable: true,
	},
	{
		name: "a malformed answer needs a connector update",
		failure: {
			message: "steam_response_malformed: players must be an array",
			retryable: false,
		},
		hint: "retry_on_connector_upgrade",
		sentence: "Steam sent an answer this connector cannot read.",
		retryable: false,
	},
];

for (const c of CASES) {
	test(`Steam: ${c.name}`, () => {
		const lines: string[] = [];
		setConnectorDiagnosticSink((line) => {
			lines.push(line);
		});
		let result: TerminalErrorDetails;
		try {
			result = normalizeSteamTerminalError(c.failure);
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

test("Steam: a failure no rule names passes through unchanged", () => {
	const failure: TerminalErrorDetails = {
		message: "a stop nobody has named yet",
		retryable: false,
	};
	assert.deepEqual(normalizeSteamTerminalError(failure), failure);
});

test("Steam: a stop that cannot be retried is not promised a retry", () => {
	for (const message of ["steam_http_503: upstream", "steam_http_500"]) {
		const failure: TerminalErrorDetails = { message, retryable: false };
		const result = normalizeSteamTerminalError(failure);
		assert.notEqual(result.recovery_hint, "retry_by_runtime", message);
	}
});
