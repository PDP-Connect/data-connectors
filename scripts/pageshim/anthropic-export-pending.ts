// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

type Message = { type: string; [key: string]: unknown };

/** The Claude old-format pending branch stages a request reference, not an
 * inventory watermark. PageShim's retryable deferred outcome keeps it while
 * withholding complete/empty coverage. Keep the desktop reason unchanged. */
export function deferPendingClaudeExport(message: Message): Message {
	const hint = message.recovery_hint as
		| { action?: unknown; retryable?: unknown }
		| undefined;
	if (
		message.type === "SKIP_RESULT" &&
		message.reason === "export_pending" &&
		hint?.action === "retry_by_runtime" &&
		hint.retryable === true
	) {
		return { ...message, reason: "export_pending_deferred" };
	}
	return message;
}
