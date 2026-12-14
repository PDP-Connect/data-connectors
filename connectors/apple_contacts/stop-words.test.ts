// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A stopped Apple Contacts sync gives DataConnect a reason it knows (a recovery
 * hint) and at most one plain sentence. The raw message, with its codes and
 * `key=value` tokens, is technical detail in the run log.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { setConnectorDiagnosticSink } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import { isOnePlainSentence } from "../../packages/polyfill-connectors/src/plain-stop.ts";
import type { TerminalErrorDetails } from "../../packages/polyfill-connectors/src/terminal-error.ts";
import { normalizeAppleContactsTerminalError } from "./index.ts";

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
		name: "a rejected Apple ID asks to enter it again",
		failure: {
			message: "Apple ID or app-specific password was rejected",
			retryable: false,
			code: "auth_failed",
		},
		hint: "refresh_credentials",
		sentence:
			"Apple did not accept the Apple ID or app-specific password, so enter them again.",
		retryable: false,
		code: "auth_failed",
	},
	{
		name: "missing credentials ask to enter them, with no variable names",
		failure: {
			message:
				"APPLE_ID and APPLE_APP_SPECIFIC_PASSWORD credentials were not provided",
			retryable: false,
			code: "auth_failed",
		},
		hint: "refresh_credentials",
		sentence: "Enter your Apple ID and an app-specific password.",
		retryable: false,
		code: "auth_failed",
		logged: "APPLE_ID",
	},
	{
		name: "a refused redirect is not worth a retry",
		failure: {
			message: "unsafe redirect to https://evil.example refused",
			retryable: false,
			code: "unsafe_redirect_refused",
		},
		hint: "not_retriable",
		sentence:
			"Apple's contacts service sent DataConnect to an address it does not trust.",
		retryable: false,
		code: "unsafe_redirect_refused",
	},
	{
		name: "a transient request failure is tried again",
		failure: {
			message: "carddav_sync_collection_failed: HTTP 503",
			retryable: true,
			code: "carddav_request_failed",
		},
		hint: "retry_by_runtime",
		sentence:
			"Apple Contacts did not respond, and the next sync will try again.",
		retryable: true,
		code: "carddav_request_failed",
	},
	{
		name: "a structural request failure needs a connector update",
		failure: {
			message: "carddav_discovery_too_many_redirects",
			retryable: false,
			code: "discovery_failed",
		},
		hint: "retry_on_connector_upgrade",
		sentence: "Apple Contacts sent an answer this connector cannot read.",
		retryable: false,
		code: "discovery_failed",
	},
];

for (const c of CASES) {
	test(`Apple Contacts: ${c.name}`, () => {
		const lines: string[] = [];
		setConnectorDiagnosticSink((line) => {
			lines.push(line);
		});
		let result: TerminalErrorDetails;
		try {
			result = normalizeAppleContactsTerminalError(c.failure);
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

test("Apple Contacts: an HTTP-status failure that is not retryable passes through unchanged", () => {
	for (const failure of [
		{
			message: "carddav_list_addressbooks_failed: HTTP 503",
			retryable: false,
			code: "carddav_request_failed",
		},
		{
			message: "carddav_discovery_home_set_failed status=503",
			retryable: false,
			code: "discovery_failed",
		},
	] satisfies TerminalErrorDetails[]) {
		assert.deepEqual(normalizeAppleContactsTerminalError(failure), failure);
	}
});

test("Apple Contacts: a failure no rule names passes through unchanged", () => {
	const failure: TerminalErrorDetails = {
		message: "a stop nobody has named yet",
		retryable: false,
	};
	assert.deepEqual(normalizeAppleContactsTerminalError(failure), failure);
});
