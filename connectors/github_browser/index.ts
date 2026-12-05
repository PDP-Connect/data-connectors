#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { isMainModule } from "@pdpp/connector-protocol";
import { manualBrowserLogin } from "../../packages/polyfill-connectors/src/browser-handoff.ts";
import {
	type BrowserCollectContext,
	type EnsureSessionArgs,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { collectGitHubBrowser } from "./collector.ts";
import type { BrowserPageObservation } from "./page-evidence.ts";
import { probeGitHubBrowserSession } from "./probe.ts";
import { validateRecord } from "./schemas.ts";

const GITHUB_API_USER_AGENT = "pdp-connect-github-browser";
const GITHUB_API_TIMEOUT_MS = 30_000;
// GitHub names a secondary-limit refusal only in its body message.
const SECONDARY_LIMIT_STATUSES = [403, 429];
const SECONDARY_LIMIT_MESSAGE = /secondary rate limit/iu;
const CONTRIBUTION_CALENDAR_SELECTOR =
	"td.ContributionCalendar-day[data-date], rect.day[data-date]";
const CONTRIBUTION_CALENDAR_MINIMUM_DAYS = 365;
const CONTRIBUTION_CALENDAR_WAIT_TIMEOUT_MS = 8_000;

export async function openContributionPage(
	page: BrowserCollectContext["page"],
	url: string,
): Promise<BrowserPageObservation> {
	let navigated = false;
	let lastError: unknown;
	for (let attempt = 0; attempt < 3; attempt += 1) {
		try {
			await page.goto(url, { waitUntil: "domcontentloaded" });
			navigated = true;
			break;
		} catch (error) {
			lastError = error;
		}
	}
	if (!navigated)
		throw lastError instanceof Error
			? lastError
			: new Error("github_browser_navigation_failed");
	try {
		const ready = await page.waitForFunction(
			({ minimumDays, selector }) => {
				const heading = document.querySelector("h2#js-contribution-activity-description");
				const cells = Array.from(document.querySelectorAll(selector));
				if (heading === null || cells.length < minimumDays) return false;
				const pending = '[aria-busy="true"], [data-loading="true"], .loading, .AnimatedEllipsis, .skeleton, .Skeleton, include-fragment[src]';
				const unreadable = (node: Element): boolean =>
					node.closest(pending) !== null || node.querySelector(pending) !== null;
				const graph = heading.closest(".js-yearly-contributions, .js-calendar-graph")
					?? heading.parentElement;
				return !unreadable(heading) && (graph === null || !unreadable(graph)) &&
					cells.every((cell) => !unreadable(cell));
			},
			{
				minimumDays: CONTRIBUTION_CALENDAR_MINIMUM_DAYS,
				selector: CONTRIBUTION_CALENDAR_SELECTOR,
			},
			{ timeout: CONTRIBUTION_CALENDAR_WAIT_TIMEOUT_MS },
		);
		await ready.dispose();
	} catch {
		// Leave incomplete pages for the collector's completeness check to skip.
	}
	return {
		requestedUrl: url,
		currentUrl: await page.evaluate(() => location.href),
		html: await page.content(),
	};
}

async function openGitHubPage(
	page: BrowserCollectContext["page"],
	url: string,
): Promise<BrowserPageObservation> {
	let lastError: unknown;
	for (let attempt = 0; attempt < 3; attempt += 1) {
		try {
			await page.goto(url, { waitUntil: "domcontentloaded" });
			await page
				.waitForFunction(() => document.readyState === "complete", undefined, {
					timeout: 4_000,
				})
				.catch(() => undefined);
			return {
				requestedUrl: url,
				currentUrl: await page.evaluate(() => location.href),
				html: await page.content(),
			};
		} catch (error) {
			lastError = error;
		}
	}
	throw lastError instanceof Error
		? lastError
		: new Error("github_browser_navigation_failed");
}

async function ensureSession({
	assist,
	capture,
	completeAssistance,
	page,
	sendInteraction,
}: EnsureSessionArgs): Promise<void> {
	if (await probeGitHubBrowserSession(page)) return;
	await page.goto("https://github.com/login", {
		waitUntil: "domcontentloaded",
	});
	const ready = await manualBrowserLogin({
		assist,
		capture,
		completeAssistance,
		isProbeSuccessful: (result) => result === true,
		message:
			"Sign in to GitHub in the secure browser, then continue. Collection starts once the session is verified.",
		page,
		probe: () => probeGitHubBrowserSession(page),
		readinessProbe: (readinessPage) => probeGitHubBrowserSession(readinessPage),
		readinessProbeOnHandoffPage: true,
		sendInteraction,
		timeoutSeconds: 30 * 60,
	});
	if (!ready) throw new Error("github_browser_session_missing");
}

interface ApiReply {
	readonly status: number;
	readonly responseUrl: string;
	readonly link: string | null;
	/** Raw `x-ratelimit-*` and `retry-after` header values. */
	readonly headers: {
		readonly remaining: string | null;
		readonly reset: string | null;
		readonly retryAfter: string | null;
	};
	/** Parsed body of a 2xx reply; null otherwise. */
	readonly data: unknown;
	/** A 403 or 429 whose body names GitHub's secondary rate limit. */
	readonly secondaryRateLimit?: boolean;
}

/** Turn one reply into the collector's result, or a typed error for a refusal. */
function toApiResult(url: string, reply: ApiReply) {
	const number = (value: string | null): number | null =>
		value !== null && /^\d+$/u.test(value) ? Number(value) : null;
	const rateLimit = {
		remaining: number(reply.headers.remaining),
		resetEpochSeconds: number(reply.headers.reset),
		retryAfterSeconds: number(reply.headers.retryAfter),
		...(reply.secondaryRateLimit === true ? { secondary: true } : {}),
	};
	// Carry status for the collector and backoff hints for the pacer.
	if (reply.status < 200 || reply.status > 299)
		throw Object.assign(new Error(`github_browser_http_${reply.status}`), { status: reply.status, rateLimit });
	return {
		requestedUrl: url,
		responseUrl: reply.responseUrl,
		status: reply.status,
		link: reply.link,
		rateLimit,
		data: reply.data,
	};
}

/** The call leaves from this process, cookie-less. */
export async function fetchFromHost(url: string): Promise<ApiReply> {
	const response = await fetch(url, {
		headers: {
			Accept: "application/vnd.github+json",
			"User-Agent": GITHUB_API_USER_AGENT,
			"X-GitHub-Api-Version": "2022-11-28",
		},
		signal: AbortSignal.timeout(GITHUB_API_TIMEOUT_MS),
	});
	return {
		status: response.status,
		responseUrl: response.url,
		link: response.headers.get("Link"),
		headers: {
			remaining: response.headers.get("x-ratelimit-remaining"),
			reset: response.headers.get("x-ratelimit-reset"),
			retryAfter: response.headers.get("retry-after"),
		},
		data: response.ok ? await response.json() : null,
		secondaryRateLimit: !response.ok && SECONDARY_LIMIT_STATUSES.includes(response.status) &&
			SECONDARY_LIMIT_MESSAGE.test(await response.text().catch(() => "")),
	};
}

/** The call leaves from the run's page, so it uses the user's own browser and address. */
export function fetchFromPage(page: BrowserCollectContext["page"], url: string): Promise<ApiReply> {
	return page.evaluate(async (target) => {
		const response = await fetch(target, {
			headers: {
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2022-11-28",
			},
		});
		return {
			status: response.status,
			responseUrl: response.url,
			link: response.headers.get("Link"),
			headers: {
				remaining: response.headers.get("x-ratelimit-remaining"),
				reset: response.headers.get("x-ratelimit-reset"),
				retryAfter: response.headers.get("retry-after"),
			},
			data: response.ok ? await response.json() : null,
			// Mirrors SECONDARY_LIMIT_STATUSES and SECONDARY_LIMIT_MESSAGE; the page has no imports.
			secondaryRateLimit: !response.ok && (response.status === 403 || response.status === 429) &&
				/secondary rate limit/iu.test(await response.text().catch(() => "")),
		};
	}, url);
}

export async function collect({
	browserSurface,
	emit,
	emitRecord,
	emittedAt,
	page,
	progress,
	reportStreamFailure,
	requested,
	state,
}: Pick<
	BrowserCollectContext,
	| "browserSurface"
	| "emit"
	| "emitRecord"
	| "page"
	| "progress"
	| "reportStreamFailure"
	| "requested"
	| "state"
> & Partial<Pick<BrowserCollectContext, "emittedAt">>): Promise<void> {
	// Only the desktop runtime sets `browserSurface`: the connector runs on the
	// user's own machine, so a call from this process is the user's call. A host
	// that runs the connector elsewhere (PageShim, including the server-side
	// streaming host) does not set it, and there a Node-side fetch would leave
	// from the host's address and share GitHub's anonymous limits across users.
	// Without the signal, keep the calls in the page.
	const apiFromHost = browserSurface !== undefined;
	const services = {
		apiFromHost,
		fetchPublicJson: async (url: string) =>
			toApiResult(url, await (apiFromHost ? fetchFromHost(url) : fetchFromPage(page, url))),
		now: () => new Date(),
		openPage: async (url: string) => openGitHubPage(page, url),
		openContributionPage: async (url: string) =>
			openContributionPage(page, url),
		sleep: async (ms: number) =>
			new Promise<void>((resolve) => setTimeout(resolve, ms)),
	};
	await progress("Collecting the selected GitHub browser streams");
	await collectGitHubBrowser(
		{
			emit,
			emitRecord,
			...(emittedAt === undefined ? {} : { emittedAt }),
			progress,
			...(reportStreamFailure === undefined ? {} : { reportStreamFailure }),
			requested: new Set(requested.keys()),
			state,
		},
		services,
	);
}

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "github_browser",
		validateRecord,
		browser: { profileName: "github_browser" },
		ensureSession,
		probeSession: ({ page }) => probeGitHubBrowserSession(page),
		probeSessionIsAuthoritative: true,
		collect,
	});
}
