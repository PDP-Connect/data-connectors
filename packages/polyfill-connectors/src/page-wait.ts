// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Fixed waits on a page, recorded in the run's wait totals.
 *
 * A wait ends early only on positive evidence that the data is complete (a
 * parsed response, an authoritative count, a pagination end). A quiet DOM
 * count is not such evidence: the next batch can render after the quiet
 * window. Until a connector has positive evidence, it keeps its fixed wait
 * here, so the totals show what the wait costs.
 */
import type { Page } from "playwright";
import { recordWait } from "./wait-ledger.ts";

/** A fixed pause on the page, recorded under `reason`. */
export async function pausePage(
	page: Pick<Page, "waitForTimeout">,
	ms: number,
	reason: string,
): Promise<void> {
	const started = performance.now();
	try {
		await page.waitForTimeout(ms);
	} finally {
		// A page that closes mid-pause still spent this time waiting.
		recordWait(reason, performance.now() - started);
	}
}
