// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Wait for the page to change instead of for a fixed time.
 *
 * A scroll walk used to sleep a fixed time after each scroll, then count the
 * rows. `waitForSelectorCountChange` returns as soon as the row count changes
 * and then holds still for `quietMs`, and otherwise at `timeoutMs`. With
 * `timeoutMs` set to the old fixed sleep, a round can only get shorter.
 *
 * A timeout is never evidence that a list ended. Callers keep their own end
 * evidence and their "N unchanged rounds" stall rule; a wait that returns
 * early can cost an extra round, never a row.
 * docs/models/youtube-history-walk checks this for the YouTube history walk.
 *
 * The wait runs inside the page as one evaluate call, so on the phone it is
 * one bridge round trip, not one per poll.
 */
import type { Page } from "playwright";
import { recordWait } from "./wait-ledger.ts";

/**
 * `changed`: the count changed and held still. `timeout`: it did not change.
 * `idle`: nothing was loading, so the wait did not start (see `loadingSelector`).
 */
export type PageChange = "changed" | "timeout" | "idle";

/** Below the PageShim bridge's 30 s limit on one call. */
const MAX_IN_PAGE_WAIT_MS = 25_000;
const POLL_MS = 50;
const DEFAULT_QUIET_MS = 150;

interface CountWaitArgs {
	selector: string;
	loadingSelector: string | null;
	timeoutMs: number;
	quietMs: number;
	pollMs: number;
}

/**
 * Runs in the page. Self-contained: Playwright and the PageShim facade send
 * its source text, so it may not call anything outside itself.
 */
function waitForCountChangeInBrowser(args: CountWaitArgs): Promise<PageChange> {
	const start = document.querySelectorAll(args.selector).length;
	const began = Date.now();
	if (args.loadingSelector !== null) {
		const loaders = Array.from(document.querySelectorAll(args.loadingSelector));
		const screen = window.innerHeight;
		if (
			loaders.length > 0 &&
			loaders.every((node) => {
				const box = node.getBoundingClientRect();
				return box.top > screen * 3 || box.bottom < -screen;
			})
		)
			return Promise.resolve("idle");
	}
	return new Promise((resolve) => {
		let last = start;
		let changedAt = -1;
		const timer = setInterval(() => {
			const now = Date.now();
			const current = document.querySelectorAll(args.selector).length;
			if (current !== last) {
				last = current;
				changedAt = current === start ? -1 : now;
			}
			if (changedAt >= 0 && now - changedAt >= args.quietMs) {
				clearInterval(timer);
				resolve("changed");
			} else if (now - began >= args.timeoutMs) {
				clearInterval(timer);
				resolve(last === start ? "timeout" : "changed");
			}
		}, args.pollMs);
	});
}

/**
 * Wait until the number of nodes matching `selector` changes and then stays
 * the same for `quietMs`, or until `timeoutMs`. Records the wait under
 * `reason` in the run's wait totals.
 *
 * `loadingSelector` names the element whose arrival near the viewport makes
 * the page load more rows, such as YouTube's continuation item. If such
 * elements exist and all are more than two screens below the viewport (or
 * above it), no load is coming and the wait returns "idle" at once. If none
 * exist the wait runs as usual: a page may drop the element while it loads.
 *
 * If the page navigates or closes during the wait, this sleeps out the rest
 * of `timeoutMs`, as the fixed wait it replaces did, and the caller's next
 * read sees the page as it is.
 */
export async function waitForSelectorCountChange(
	page: Pick<Page, "evaluate">,
	options: {
		selector: string;
		loadingSelector?: string;
		timeoutMs: number;
		quietMs?: number;
		reason: string;
	},
): Promise<PageChange> {
	const timeoutMs = Math.max(
		0,
		Math.min(options.timeoutMs, MAX_IN_PAGE_WAIT_MS),
	);
	const started = performance.now();
	let outcome: PageChange | null = null;
	try {
		const result: unknown = await page.evaluate(waitForCountChangeInBrowser, {
			selector: options.selector,
			loadingSelector: options.loadingSelector ?? null,
			timeoutMs,
			quietMs: options.quietMs ?? DEFAULT_QUIET_MS,
			pollMs: POLL_MS,
		});
		if (result === "changed" || result === "timeout" || result === "idle")
			outcome = result;
	} catch {
		// Fall through to the fixed wait below.
	}
	if (outcome === null) {
		const left = timeoutMs - (performance.now() - started);
		if (left > 0) await new Promise((resolve) => setTimeout(resolve, left));
		outcome = "timeout";
	}
	recordWait(
		options.reason,
		performance.now() - started,
		outcome === "timeout",
	);
	return outcome;
}

/** A fixed pause on the page, recorded under `reason`. */
export async function pausePage(
	page: Pick<Page, "waitForTimeout">,
	ms: number,
	reason: string,
): Promise<void> {
	const started = performance.now();
	await page.waitForTimeout(ms);
	recordWait(reason, performance.now() - started);
}
