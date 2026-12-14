// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Plain words for a sync that stops.
 *
 * DataConnect names the button from the reason a stop carries: the closed
 * `recovery_hint` vocabulary of the collection profile (sign in again, finish a
 * step, try again later) and the typed `code`. It never shows a connector's
 * free-form message as the reason. When a message is shown at all, it must be
 * one sentence a person can act on. Guesses about causes, internal codes and
 * `key=value` tokens are technical detail: they go to the run log through
 * `connectorDiagnostic`, the one technical channel the protocol offers.
 *
 * A connector lists its stop rules once and passes the result as
 * `normalizeTerminalError`. The first rule whose pattern matches the thrown
 * code or message decides the hint and the sentence. A failure no rule matches
 * passes through unchanged, so a stop the connector cannot yet name is never
 * given a made-up reason.
 */

import { connectorDiagnostic } from "./connector-diagnostic.ts";
import type { NormalizeTerminalError } from "./connector-runtime.ts";
import type { TerminalErrorDetails } from "./terminal-error.ts";

/** The `recovery_hint` actions DataConnect words, by action. */
export type StopHint =
	| "manual_action_required"
	| "not_retriable"
	| "refresh_credentials"
	| "retry_by_runtime"
	| "retry_on_connector_upgrade"
	| "update_selector"
	| "upstream_unblock";

export interface StopRule {
	/** Typed code to carry. Absent keeps the code the failure already has. */
	code?: string;
	hint: StopHint;
	/**
	 * Tested against the failure's code, its message and, when it carries one,
	 * `hint=<action>` for the recovery hint it already has, on separate lines.
	 */
	match: RegExp;
	/**
	 * Whether a retry can help. Absent keeps the failure's own claim: a stop
	 * keeps whatever retry behaviour it had before it was given plain words.
	 */
	retryable?: boolean;
	/** The one sentence a person reads. See `isOnePlainSentence`. */
	sentence: string;
	/** When set, the rule applies only to a failure with this retry claim. */
	whenRetryable?: boolean;
}

const DETAIL_MAX_CHARS = 240;

/**
 * Playwright ends an action failure with a "Call log:" that quotes the value
 * being typed, so a password box that stops responding would put the password
 * in the run log. Cut here, before any connector's own scrubber runs.
 */
function withoutCallLog(message: string): string {
	return message.replace(/\s*Call log:[\s\S]*$/iu, "");
}

/** Free text bounded for the run log: no links, no addresses, one line. */
function boundedDetail(message: string): string {
	return message
		.replace(/https?:\/\/\S+/giu, "[url]")
		.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu, "[email]")
		.replace(/\s+/gu, " ")
		.trim()
		.slice(0, DETAIL_MAX_CHARS);
}

/**
 * Build a `normalizeTerminalError` from ordered stop rules. The original code
 * and message go to the run log as one diagnostic line, so nothing a developer
 * needs is lost when the sentence replaces them.
 */
export function plainStops(
	source: string,
	rules: readonly StopRule[],
	options: { scrub?: (message: string) => string } = {},
): NormalizeTerminalError {
	const scrub = options.scrub ?? boundedDetail;
	return (failure: TerminalErrorDetails): TerminalErrorDetails => {
		const action =
			typeof failure.recovery_hint === "string"
				? failure.recovery_hint
				: failure.recovery_hint?.action;
		const subject = `${failure.code ?? ""}\n${failure.message}${
			action === undefined ? "" : `\nhint=${action}`
		}`;
		const rule = rules.find(
			(candidate) =>
				candidate.match.test(subject) &&
				(candidate.whenRetryable === undefined ||
					candidate.whenRetryable === failure.retryable) &&
				// DataConnect reads `retry_by_runtime` as "a retry is armed". A
				// failure that is not retryable has none, so no rule may pair them.
				(candidate.hint !== "retry_by_runtime" || failure.retryable === true),
		);
		if (!rule) {
			return failure;
		}
		const code = rule.code ?? failure.code;
		connectorDiagnostic(source, "stopped", {
			code,
			detail: scrub(withoutCallLog(failure.message)),
			hint: rule.hint,
		});
		// A hint the failure already carries for the same action keeps its own
		// `retryable` bit, so giving the stop plain words does not change it.
		const own = failure.recovery_hint;
		const keepOwn =
			typeof own === "object" && own !== null && own.action === rule.hint;
		return {
			...(code === undefined ? {} : { code }),
			message: rule.sentence,
			recovery_hint: keepOwn ? own : rule.hint,
			retryable: rule.retryable ?? failure.retryable,
		};
	};
}

const SNAKE_CASE_TOKEN = /\b[a-z0-9]+(?:_[a-z0-9]+)+\b/u;
const KEY_VALUE_TOKEN = /\b\w+=\S/u;
const ENVIRONMENT_VARIABLE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/u;
const LINK = /https?:\/\//iu;
const SENTENCE_END = /[.!?](?=\s|$)/gu;

/**
 * Whether `text` is one sentence a person can read: no internal codes, no
 * `key=value` tokens, no links or variable names, and no second sentence.
 * Guesses are not detectable by pattern; the rule list in each connector is
 * where those are kept out.
 */
export function isOnePlainSentence(text: string): boolean {
	const trimmed = text.trim();
	if (trimmed.length === 0 || /[\n;]/u.test(trimmed)) {
		return false;
	}
	if (
		SNAKE_CASE_TOKEN.test(trimmed) ||
		KEY_VALUE_TOKEN.test(trimmed) ||
		ENVIRONMENT_VARIABLE.test(trimmed) ||
		LINK.test(trimmed)
	) {
		return false;
	}
	return (trimmed.match(SENTENCE_END) ?? []).length <= 1;
}
