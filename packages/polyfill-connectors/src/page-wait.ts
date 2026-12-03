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

/** Below the PageShim bridge's 30 s limit on one call. */
const MAX_IN_PAGE_WAIT_MS = 25_000;
const POLL_MS = 50;

/**
 * Run one in-page wait that is capped at `timeoutMs`. If the page cannot run
 * it (it navigated, closed, or answered with something that is not one of
 * `outcomes`), the rest of `timeoutMs` is slept out, as the fixed wait it
 * replaces did, and the outcome is "timeout".
 *
 * By default this sleeps with a timer and records the whole wait under
 * `reason`. A caller can pass `fallbackSleep`, a sleep that records its own
 * time (for example `politeDelay`); then only the time before the fallback is
 * recorded here, so the run's totals count each millisecond once.
 */
async function runCappedPageWait<T extends string>(
	run: () => Promise<unknown>,
	outcomes: readonly T[],
	timeoutMs: number,
	reason: string,
	fallbackSleep?: (ms: number) => Promise<void>,
): Promise<T | "timeout"> {
	const started = performance.now();
	let outcome: T | "timeout" | null = null;
	try {
		const result = await run();
		outcome = outcomes.find((known) => known === result) ?? null;
	} catch {
		// Fall through to the fixed wait below.
	}
	if (outcome !== null) {
		recordWait(reason, performance.now() - started, outcome === "timeout");
		return outcome;
	}
	const left = timeoutMs - (performance.now() - started);
	if (fallbackSleep) {
		recordWait(reason, performance.now() - started, true);
		if (left > 0) await fallbackSleep(left);
		return "timeout";
	}
	if (left > 0) await new Promise((resolve) => setTimeout(resolve, left));
	recordWait(reason, performance.now() - started, true);
	return "timeout";
}

/**
 * `stable`: the selector matched at least `minCount` nodes, and the count and
 * the page address held still for `quietMs`. `path`: the page address matched
 * one of `exitOnPath`. `timeout`: neither happened by `timeoutMs`.
 */
export type SelectorStable = "stable" | "path" | "timeout";

interface CountStableArgs {
	selector: string;
	minCount: number;
	exitOnPath: Array<{ source: string; flags: string }>;
	timeoutMs: number;
	quietMs: number;
	pollMs: number;
}

/**
 * Runs in the page. Self-contained: Playwright and the PageShim facade send its source text. No
 * named inner functions: the bundler that compiles this file wraps them in a
 * helper that does not exist in the page.
 */
function waitForCountStableInBrowser(
	args: CountStableArgs,
): Promise<SelectorStable> {
	const began = Date.now();
	const paths = args.exitOnPath.map(
		(pattern) => new RegExp(pattern.source, pattern.flags),
	);
	return new Promise((resolve) => {
		let lastCount = -1;
		let lastHref = "";
		let since = began;
		const timer = setInterval(() => {
			const now = Date.now();
			const count = document.querySelectorAll(args.selector).length;
			if (count !== lastCount || location.href !== lastHref) {
				lastCount = count;
				lastHref = location.href;
				since = now;
			}
			if (paths.some((re) => re.test(location.pathname))) {
				clearInterval(timer);
				resolve("path");
			} else if (count >= args.minCount && now - since >= args.quietMs) {
				clearInterval(timer);
				resolve("stable");
			} else if (now - began >= args.timeoutMs) {
				clearInterval(timer);
				resolve("timeout");
			}
		}, args.pollMs);
	});
}

/**
 * Wait until at least `minCount` (default 1) nodes match `selector` and the
 * count has stayed the same for `quietMs`, or until `timeoutMs`. Use it where
 * a fixed "let the page settle" sleep sat before a read of those nodes. With
 * `timeoutMs` set to the old sleep, the wait can only get shorter.
 *
 * `exitOnPath` lists patterns tested against the page's path. A match ends the
 * wait at once with "path", so a redirect to a login or offer page is not
 * waited out. The caller still runs its own checks of the page afterwards.
 *
 * A match that is still changing, or never appears, runs to `timeoutMs`. The
 * caller reads the page as it is, so "timeout" is the old behaviour, not an
 * error. A `timeoutMs` of 0 returns at once without touching the page.
 *
 * If the page navigates or closes during the wait, see `fallbackSleep`.
 */
export async function waitForSelectorCountStable(
	page: Pick<Page, "evaluate">,
	options: {
		selector: string;
		minCount?: number;
		exitOnPath?: readonly RegExp[];
		quietMs: number;
		timeoutMs: number;
		reason: string;
		fallbackSleep?: (ms: number) => Promise<void>;
	},
): Promise<SelectorStable> {
	const timeoutMs = Math.max(
		0,
		Math.min(options.timeoutMs, MAX_IN_PAGE_WAIT_MS),
	);
	if (timeoutMs === 0) return "timeout";
	return await runCappedPageWait(
		() =>
			page.evaluate(waitForCountStableInBrowser, {
				selector: options.selector,
				minCount: options.minCount ?? 1,
				exitOnPath: (options.exitOnPath ?? []).map((re) => ({
					source: re.source,
					flags: re.flags,
				})),
				timeoutMs,
				quietMs: options.quietMs,
				pollMs: POLL_MS,
			}),
		["stable", "path", "timeout"] as const,
		timeoutMs,
		options.reason,
		options.fallbackSleep,
	);
}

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
