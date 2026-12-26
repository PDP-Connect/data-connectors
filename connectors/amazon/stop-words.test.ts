// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A stopped Amazon sync gives DataConnect a reason it knows (a recovery
 * hint) and at most one plain sentence. The raw message, with its codes and
 * `key=value` tokens, is technical detail in the run log.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { setConnectorDiagnosticSink } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import { isOnePlainSentence } from "../../packages/polyfill-connectors/src/plain-stop.ts";
import type { TerminalErrorDetails } from "../../packages/polyfill-connectors/src/terminal-error.ts";
import { normalizeAmazonTerminalError } from "./index.ts";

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
		name: "a sign-in or security check stop asks for a new sign-in",
		failure: {
			message: "amazon_empty_list_page_source_auth_or_challenge",
			retryable: false,
			code: "amazon_empty_list_page_source_auth_or_challenge",
			recovery_hint: "refresh_credentials",
		},
		hint: "refresh_credentials",
		sentence: "Amazon asked for a new sign-in, so sign in again.",
		retryable: false,
		code: "amazon_empty_list_page_source_auth_or_challenge",
		logged: "amazon_empty_list_page_source_auth_or_challenge",
	},
	{
		name: "a dead session asks for a new sign-in",
		failure: {
			message: "amazon_session_failed: amazon_session_required",
			retryable: false,
			code: "amazon_session_required",
		},
		hint: "refresh_credentials",
		sentence: "Amazon asked for a new sign-in, so sign in again.",
		retryable: false,
		code: "amazon_session_required",
	},
	{
		name: "a sign-in left unfinished in the browser is a step for the person",
		failure: {
			message: "amazon_session_failed: amazon_login_manual_incomplete",
			retryable: false,
		},
		hint: "manual_action_required",
		sentence: "Finish the Amazon sign-in in the secure browser.",
		retryable: false,
	},
	{
		name: "a sign-in that did not land after submit asks for a new sign-in",
		failure: {
			message: "amazon_session_failed: amazon_login_incomplete_after_submit",
			retryable: false,
		},
		hint: "refresh_credentials",
		sentence: "Amazon did not finish signing in, so sign in again.",
		retryable: false,
	},
	{
		name: "an empty history for a year that had orders asks the person to look",
		failure: {
			message: "amazon_empty_list_page_amazon_empty_history_after_prior_orders",
			retryable: false,
		},
		hint: "manual_action_required",
		sentence:
			"Check your Amazon order history in a browser, then try this sync again.",
		retryable: false,
	},
	{
		name: "a page the connector cannot read is a site change",
		failure: {
			message: "amazon_empty_list_page_selector_drift",
			retryable: false,
		},
		hint: "update_selector",
		sentence: "Amazon's order page looks different, so it cannot be read yet.",
		retryable: false,
	},
	{
		name: "a list that did not load is tried again",
		failure: {
			message: "amazon_list_page_readiness_timeout",
			retryable: true,
		},
		hint: "retry_by_runtime",
		sentence:
			"Amazon's order list did not finish loading, and the next sync will continue.",
		retryable: true,
	},
];

for (const c of CASES) {
	test(`Amazon: ${c.name}`, () => {
		const lines: string[] = [];
		setConnectorDiagnosticSink((line) => {
			lines.push(line);
		});
		let result: TerminalErrorDetails;
		try {
			result = normalizeAmazonTerminalError(c.failure);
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

test("Amazon: a failure no rule names passes through unchanged", () => {
	const failure: TerminalErrorDetails = {
		message: "a stop nobody has named yet",
		retryable: false,
	};
	assert.deepEqual(normalizeAmazonTerminalError(failure), failure);
});

test("Amazon: a stop that cannot be retried is not promised a retry", () => {
	for (const message of [
		"amazon_walk_page_budget: 50",
		"amazon_walk_time_budget",
		"amazon_list_page_navigation_failed",
		"amazon_empty_list_page_renderer_diagnostics_failed",
		"amazon_empty_list_page_empty_first_page_without_terminal_signal",
		"amazon_empty_list_page_empty_later_page_without_end_signal",
	]) {
		const failure: TerminalErrorDetails = { message, retryable: false };
		const result = normalizeAmazonTerminalError(failure);
		assert.notEqual(result.recovery_hint, "retry_by_runtime", message);
	}
});
