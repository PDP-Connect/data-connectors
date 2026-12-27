// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * IMAP transport error classification for Gmail connector.
 * Distinguishes transient network/deadline errors (retryable) from terminal
 * auth rejections (non-retryable) by checking error code first, then message.
 * Auth rejection (invalid credentials, disabled IMAP) remains non-retryable.
 */

// A throttled sync is the service asking for a slower pace, not a dead
// end: the next sync must try again, so it is transient like a dropped
// connection. Without this a THROTTLED stop ended retryable:false with
// the server's raw words, and no later sync was promised.
const TRANSIENT_IMAP_MESSAGE_PATTERN =
	/ECONN|ETIMEDOUT|fetch failed|EPIPE|timeout|THROTTLED|too many simultaneous connections|too many requests|rate limit/i;

/**
 * Classify an IMAP transport error as transient (retryable) or terminal.
 * Checks both error code (structured, from imapflow) and message (fallback).
 *
 * Transient (retryable):
 *   - ImapFlow codes: CONNECT_TIMEOUT, GREETING_TIMEOUT, UPGRADE_TIMEOUT
 *   - OS codes: ECONNRESET, ECONNREFUSED, ECONNABORTED
 *   - Message patterns: ETIMEDOUT, fetch failed, EPIPE, timeout
 *
 * Terminal (non-retryable):
 *   - Auth codes: BAD_AUTH, AUTH_FAILED, etc.
 *   - Auth messages: "invalid credentials", "[Gmail] IMAP is disabled", etc.
 */
export function isImapTransientError(err: unknown): boolean {
	// Structured check: error code from imapflow or OS.
	if (err instanceof Error) {
		const errWithCode = err as Error & { code?: string };
		const code = errWithCode.code?.toUpperCase() ?? "";
		// Transient deadline errors from imapflow.
		if (code.includes("TIMEOUT")) {
			return true;
		}
		// OS-level transient network errors.
		if (code.includes("ECONN")) {
			return true;
		}
	}
	// Fallback: message pattern (Node.js errors, downstream HTTP clients, etc.).
	const msg = err instanceof Error ? err.message : String(err);
	return TRANSIENT_IMAP_MESSAGE_PATTERN.test(msg);
}

/**
 * The names this connector throws when Gmail refuses a SEARCH. Nothing was
 * read and the saved position did not move, so the next sync can ask again.
 */
export const GMAIL_SEARCH_REFUSED = /gmail_[a-z_]+_search_failed/;

/** Whether a sync that stopped on `err` is worth running again as it is. */
export function isRetryableStop(err: unknown): boolean {
	return (
		isImapTransientError(err) ||
		(err instanceof Error && GMAIL_SEARCH_REFUSED.test(err.message))
	);
}
