// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * How a cleanly read list of a source ended, and what a sync may say about it.
 *
 * Collection Profile §5.5 and §6.1 item 14: a list is complete only when the
 * source itself showed its end. A missing Next control, a short page, a
 * timeout or the connector's own page limit is not proof.
 *
 * A failed read has no `ListEnd`: an error page, a sign-in page, a page other
 * than the one asked for, a repeated page or a row that cannot be read goes to
 * `reportStreamFailure` or ends the run.
 */

import type { SkipResultMessage } from "./unproven-enumeration.ts";

export type ListEnd =
	/** The source showed the end: its own end control or last page number; its
	 *  exact total, equal to the distinct items read; its own "you have none"
	 *  message; or an item that an earlier, proven read already covered. */
	| {
			kind: "proven";
			proof: "end_signal" | "total" | "empty_state" | "joined_to_proven_read";
	  }
	/** The list ended at the most this source ever shows. */
	| { kind: "source_limit" }
	/** The source showed nothing more and did not say that there is no more. */
	| { kind: "no_end_signal" };

/**
 * The SKIP_RESULT for a list whose end the source did not prove, or null for a
 * proven one, which the caller finishes with its position and coverage.
 * `oldestRecordAt` is the date of the oldest record read, if any has a date.
 */
export function unprovenListSkip(
	end: ListEnd,
	{
		message,
		oldestRecordAt,
		stream,
	}: { message: string; oldestRecordAt: string | null; stream: string },
): SkipResultMessage | null {
	if (end.kind === "proven") {
		return null;
	}
	return {
		type: "SKIP_RESULT",
		stream,
		reason: "inventory_not_proven_complete",
		message,
		recovery_hint: { action: "retry_by_runtime", retryable: true },
		diagnostics: {
			list_end: end.kind,
			...(oldestRecordAt === null ? {} : { oldest_record_at: oldestRecordAt }),
		},
	};
}
