// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Time a run spends waiting, totalled by reason.
 *
 * Every fixed pause and condition wait in a connector reports here, so a run
 * log shows how many seconds went to waiting and on what. At the end of a run
 * the runtime writes one diagnostic line per reason:
 *
 *   [runtime-diagnostic] wait_total {"reason":"youtube_history_scroll","waits":42,"ms":18311,"timeouts":3}
 *
 * `waits` counts the waits (for a scroll walk, its rounds), `ms` is their
 * total, and `timeouts` counts the condition waits that ran to their limit.
 * Reasons are fixed strings in connector code, never page or account data.
 */
import { connectorDiagnostic } from "./connector-diagnostic.ts";

interface WaitTotal {
	waits: number;
	ms: number;
	timeouts: number;
}

/** Reasons are code constants; the cap only guards against a mistake. */
const MAX_REASONS = 64;

const totals = new Map<string, WaitTotal>();

/** Add one finished wait to its reason's total. */
export function recordWait(reason: string, ms: number, timedOut = false): void {
	let total = totals.get(reason);
	if (total === undefined) {
		if (totals.size >= MAX_REASONS) return;
		total = { waits: 0, ms: 0, timeouts: 0 };
		totals.set(reason, total);
	}
	total.waits += 1;
	total.ms += Math.max(0, ms);
	if (timedOut) total.timeouts += 1;
}

/** The totals so far, longest first. */
export function waitTotals(): Array<{ reason: string } & WaitTotal> {
	return [...totals]
		.map(([reason, total]) => ({ reason, ...total, ms: Math.round(total.ms) }))
		.sort((a, b) => b.ms - a.ms);
}

/** Write one diagnostic line per reason, then start the totals again. */
export function reportWaitTotals(): void {
	for (const { reason, waits, ms, timeouts } of waitTotals())
		connectorDiagnostic("runtime", "wait_total", {
			reason,
			waits,
			ms,
			timeouts,
		});
	totals.clear();
}
