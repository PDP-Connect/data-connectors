#!/usr/bin/env node

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { openVideoMetadataMemory } from "./video-metadata-memory.ts";
import { isMainModule } from "@pdpp/connector-protocol";
/** Browser-first YouTube Collection Profile. The owner signs in in PDPP's browser. */
import type { Request, Response } from "playwright";
import { manualBrowserLogin } from "../../packages/polyfill-connectors/src/browser-handoff.ts";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	type BrowserCollectContext,
	buildFullScanCoverageMessage,
	type EnsureSessionArgs,
	runConnector,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { moreToCome } from "../../packages/polyfill-connectors/src/more-to-come.ts";
import { notedMissing } from "../../packages/polyfill-connectors/src/noted-missing.ts";
import { pausePage } from "../../packages/polyfill-connectors/src/page-wait.ts";
import {
	type BrowserVideo,
	CHANNEL_TITLE_SELECTOR,
	type HistoryVideoPage,
	openSwitchAccount,
	readChannelAbout,
	readChannelPage,
	readGoogleAccountEmail,
	readOwnAccount,
	readPlaylistHeader,
	readPlaylistLinks,
	readSubscriptions,
	readVideos,
} from "./browser-dom.ts";
import {
	enumerationEnded,
	type HistoryResponseEvidence,
	type ListEnd,
	type ListEndGap,
	type ListEndRequest,
	type ListKind,
	listEndGap,
	readHistoryResponseEvidence,
	readListEnd,
	readPageReadiness,
	requirePlaylistListId,
} from "./page-evidence.ts";
import { validateRecord } from "./schemas.ts";

export { readPageReadiness } from "./page-evidence.ts";

const HOME = "https://www.youtube.com/";
const HISTORY_READ_BATCH_SIZE = 50;
/**
 * The one limit of a history read, counted from the start of the sync. The host
 * stops a whole sync at 4 hours, so the last hour is left for the final check
 * and the save (sign-in, up to 30 minutes, comes before this clock).
 */
const HISTORY_SYNC_LIMIT_MS = 3 * 60 * 60_000;
/** The most entries of one sync, because the page gets too big: at 20,000, 3 GB measured, 4 GB with preview pictures. */
const HISTORY_SYNC_ENTRY_LIMIT = 20_000;
/** What stops a walk early with its rows good: the two limits and a dead page. */
const HISTORY_CUT_SHORT: Partial<Record<string, string>> = {
	"entry-limit": "This sync read your newest 20,000 watch history entries. It did not read older ones.",
	"time-budget": "This sync reached its time limit. It read your newest watch history entries, not the older ones.",
	"page-died": "The YouTube page stopped working during this sync. It read your newest watch history entries, not the older ones.",
};
/** What Playwright says when the tab crashed or was closed. */
const DEAD_PAGE = /(Target|Page) crashed|Target page, context or browser has been closed/;
/** To open the history page. It does not limit how long the list is read. */
const HISTORY_PAGE_LOAD_TIMEOUT_MS = 180_000;
const HISTORY_SCROLL_WAIT_MS = 1_000;
/**
 * The longest wait for one history answer to arrive whole. A healthy one, about
 * 100 entries, does so also on a very slow line (1 MB in two minutes is 70
 * kbit/s), and one that stops halfway costs about 1% of the sync's time limit.
 */
const HISTORY_ANSWER_TIMEOUT_MS = 120_000;
/**
 * The list has stopped growing after this many scrolls in a row that bring no
 * row and move no further down. At least 20 seconds, so that a slow answer is
 * not taken for the end.
 */
const HISTORY_STALL_ROUNDS = 20;
/** One progress line for each of this many history rows read. */
const HISTORY_PROGRESS_ROWS = 100;
const PAGE_HYDRATION_WAIT_MS = 2_000;
/** YouTube shows at most this many videos of one playlist. */
const PLAYLIST_VIDEO_LIMIT = 5_000;
const LIST_CONTINUATION_SELECTORS: Record<ListKind, string> = {
	history: "ytd-item-section-renderer ytd-continuation-item-renderer",
	playlist:
		"ytd-playlist-video-list-renderer ytd-continuation-item-renderer, #contents ytd-playlist-video-list-renderer ytd-continuation-item-renderer",
	"playlist-index":
		"ytd-rich-grid-renderer ytd-continuation-item-renderer, ytd-grid-renderer ytd-continuation-item-renderer",
	subscriptions:
		"ytd-expanded-shelf-contents-renderer ytd-continuation-item-renderer",
};

/** Marks a record the desktop runtime deletes; see `isTombstone` below. */
const REMOVED = "removed_from_youtube";

type CoverageFact = {
	stream: string;
	requested: true;
	source: "browser";
	emitted_count: number;
	time_range_requested: boolean;
	enumerated_count?: number;
	parsed_count?: number;
	deduped_count?: number;
	stop_reason?: string;
	next_checkpoint?: string | null;
	incomplete?: boolean;
	unresolved_date_count?: number;
};

export async function youtubeRecordId(value: string): Promise<string> {
	const digest = await globalThis.crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(value),
	);
	return Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	)
		.join("")
		.slice(0, 24);
}

/**
 * The same page in English. Dates and counts are read from page text, and
 * YouTube otherwise writes them in the account's language.
 */
export function inEnglish(address: string): string {
	const url = new URL(address);
	url.searchParams.set("hl", "en");
	return url.href;
}

export function videoIdentity(video: BrowserVideo): string {
	if (video.video_id) return video.video_id;
	const url = new URL(video.video_url);
	url.searchParams.delete("list");
	url.searchParams.delete("index");
	return url.href;
}

export function historyIdentity(
	video: BrowserVideo,
	dateReference: Date,
): string {
	const label = video.watched_date_label ?? null;
	const watchedDate = resolveWatchedDate(
		label,
		dateReference,
		video.watched_date_locale,
	);
	if (watchedDate) return `${videoIdentity(video)}|${watchedDate}`;
	const sectionLabel = label
		?.normalize("NFKC")
		.trim()
		.replace(/\s+/g, " ")
		.toLowerCase();
	// Without a date we cannot tell repeated watches of the same video apart.
	// Do not invent a date or create another record every collection day.
	return `${videoIdentity(video)}|unresolved:${sectionLabel || "unknown-section"}`;
}

function recordValue(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

/** `response.json()`, which alone waits for ever on a body that stops halfway. */
async function readAnswer(response: Response): Promise<unknown> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			response.json(),
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(
					() => reject(new Error("youtube_history_answer_timeout")),
					HISTORY_ANSWER_TIMEOUT_MS,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

class HistoryResponseTracker {
	private readonly page: BrowserCollectContext["page"];
	private readonly tokens = new Set<string>();
	private readonly requestedTokens = new Set<string>();
	private readonly preSeedResponses: Array<{
		response: Response;
		version: number;
	}> = [];
	private seeded = false;
	private preSeedOverflow = false;
	private evidenceVersion = 0;
	private processedVersion = 0;
	private latestResponse: HistoryResponseEvidence | null = null;
	private continuationItemCount = 0;
	private bootstrapReadable = false;
	private bootstrapItemCount = 0;
	private bootstrapHasContinuation = false;
	private bootstrapTokenCount = 0;
	private bootstrapRendererCounts: Readonly<Record<string, number>> = {};
	private browseResponseCount = 0;
	private correlatedResponseCount = 0;
	private uncorrelatedResponseCount = 0;
	private non2xxResponseCount = 0;
	private unrecognizedResponseCount = 0;
	private latestStatus: number | null = null;
	private pending = Promise.resolve();
	private readonly onResponse = (response: Response): void => {
		if (!response.url().includes("/youtubei/v1/browse")) return;
		const version = ++this.evidenceVersion;
		if (!this.seeded) {
			this.preSeedResponses.push({ response, version });
			return;
		}
		this.enqueue(response, version);
	};

	constructor(page: BrowserCollectContext["page"]) {
		this.page = page;
		page.on("response", this.onResponse);
	}

	seed(tokens: readonly string[], page: ListEnd): void {
		this.bootstrapReadable = page.dataReadable;
		this.bootstrapItemCount =
			page.historyBootstrapItemCount ?? page.dataItemCount;
		this.bootstrapHasContinuation = page.dataHasContinuation;
		this.bootstrapRendererCounts = page.historyBootstrapRendererCounts ?? {};
		for (const token of tokens.slice(0, 8))
			if (token.length > 0 && token.length <= 4096) this.tokens.add(token);
		this.bootstrapTokenCount = this.tokens.size;
		this.seeded = true;
		for (const queued of this.preSeedResponses.splice(0))
			this.enqueue(queued.response, queued.version);
	}

	get diagnostics() {
		return {
			bootstrapReadable: this.bootstrapReadable,
			bootstrapItemCount: this.bootstrapItemCount,
			bootstrapHasContinuation: this.bootstrapHasContinuation,
			bootstrapTokenCount: this.bootstrapTokenCount,
			bootstrapRendererCounts: this.bootstrapRendererCounts,
			browseResponseCount: this.browseResponseCount,
			correlatedResponseCount: this.correlatedResponseCount,
			uncorrelatedResponseCount: this.uncorrelatedResponseCount,
			non2xxResponseCount: this.non2xxResponseCount,
			unrecognizedResponseCount: this.unrecognizedResponseCount,
			latestStatus: this.latestStatus,
			latestRecognized: this.latestResponse?.recognized ?? null,
			latestHasContinuation: this.latestResponse?.hasContinuation ?? null,
			preSeedOverflow: this.preSeedOverflow,
		};
	}

	get latest(): HistoryResponseEvidence | null {
		return this.latestResponse;
	}

	get version(): number {
		return this.evidenceVersion;
	}

	get trackingComplete(): boolean {
		return !this.preSeedOverflow;
	}

	get allArrivalsProcessed(): boolean {
		return this.processedVersion === this.evidenceVersion;
	}

	async flush(): Promise<void> {
		await this.pending;
	}

	dispose(): void {
		this.page.off("response", this.onResponse);
	}

	private enqueue(response: Response, version: number): void {
		this.pending = this.pending.then(async () => {
			try {
				await this.inspect(response);
			} catch {
				// Keep the response chain alive when one body cannot be inspected.
			} finally {
				this.processedVersion = Math.max(this.processedVersion, version);
			}
		});
	}

	private async inspect(response: Response): Promise<void> {
		if (!response.url().includes("/youtubei/v1/browse")) return;
		this.browseResponseCount += 1;
		let requestBody: Record<string, unknown> | null = null;
		const request: Request = response.request();
		try {
			requestBody = recordValue(request.postDataJSON());
		} catch {
			this.uncorrelatedResponseCount += 1;
			return;
		}
		const requestedContinuation =
			typeof requestBody?.continuation === "string"
				? requestBody.continuation
				: null;
		if (requestedContinuation && requestedContinuation.length > 4096) return;
		const initialHistoryRequest = requestBody?.browseId === "FEhistory";
		if (
			!initialHistoryRequest &&
			(!requestedContinuation || !this.tokens.has(requestedContinuation))
		) {
			this.uncorrelatedResponseCount += 1;
			return;
		}
		this.correlatedResponseCount += 1;
		this.latestStatus = response.status();
		const repeatedRequest =
			requestedContinuation !== null &&
			this.requestedTokens.has(requestedContinuation);
		if (requestedContinuation) this.requestedTokens.add(requestedContinuation);
		if (response.status() < 200 || response.status() >= 300) {
			this.non2xxResponseCount += 1;
			this.latestResponse = {
				recognized: false,
				hasContinuation: false,
				requestedContinuation,
				nextContinuation: null,
				repeatedContinuation: false,
			};
			return;
		}
		let responseBody: unknown;
		try {
			responseBody = await readAnswer(response);
		} catch {
			this.unrecognizedResponseCount += 1;
			this.latestResponse = {
				recognized: false,
				hasContinuation: false,
				requestedContinuation,
				nextContinuation: null,
				repeatedContinuation: false,
			};
			return;
		}
		const evidence = readHistoryResponseEvidence(
			responseBody,
			requestedContinuation,
			this.requestedTokens,
		);
		if (requestedContinuation && evidence.recognized)
			this.continuationItemCount += evidence.itemCount ?? 0;
		if (!evidence.recognized) this.unrecognizedResponseCount += 1;
		this.latestResponse = {
			...evidence,
			continuationItemCount: this.continuationItemCount,
			repeatedContinuation: evidence.repeatedContinuation || repeatedRequest,
		};
		if (evidence.nextContinuation) this.tokens.add(evidence.nextContinuation);
	}
}

export function parseCount(value: string | null | undefined): number | null {
	const match = value?.replace(/,/g, "").match(/([\d.]+)\s*([KkMmBb]?)/);
	if (!match) return null;
	const n =
		Number(match[1]) *
		({ K: 1e3, M: 1e6, B: 1e9 }[match[2]?.toUpperCase() as "K" | "M" | "B"] ??
			1);
	return Number.isFinite(n) ? Math.round(n) : null;
}

/** A section label has at most day precision. Never infer a time of day. */
function localDate(date: Date): string {
	const year = date.getFullYear();
	const month = String(date.getMonth() + 1).padStart(2, "0");
	const day = String(date.getDate()).padStart(2, "0");
	return `${year}-${month}-${day}`;
}

function normalizeWatchedHeading(value: string, locale: string): string {
	const text = value.normalize("NFKC")
		.replace(/[\u061c\u200e\u200f]/g, "")
		// Keep numeric runs apart, so 1.12 and 11.2 cannot become the same text.
		.replace(/[.,]/g, " ")
		.trim()
		.replace(/\s+/g, " ")
		.toLocaleLowerCase(locale);
	// Spanish shortens September in two ways, by country and browser version.
	return new Intl.Locale(locale).language === "es"
		? text.replace(/\bsept\b/, "sep")
		: text;
}

const watchedDateTables = new Map<string, Map<string, string>>();
let watchedDateTableDay = "";
function watchedDateTable(now: Date, locale: string, explicitYear?: number): Map<string, string> {
	const today = localDate(now);
	if (watchedDateTableDay !== today) {
		watchedDateTables.clear();
		watchedDateTableDay = today;
	}
	const key = explicitYear === undefined ? locale : `${locale}:${explicitYear}`;
	const cached = watchedDateTables.get(key);
	if (cached) return cached;
	const forms: Intl.DateTimeFormatOptions[] = [
		{ day: "numeric", month: "short" },
		{ day: "numeric", month: "long" },
		{ day: "numeric", month: "short", year: "numeric" },
		{ day: "numeric", month: "long", year: "numeric" },
		{ day: "numeric", month: "numeric", year: "numeric" },
	];
	const formats = forms.map((form) => new Intl.DateTimeFormat(locale, form));
	const table = new Map<string, string>();
	const variants = new Map<string, string>();
	const add = (date: Date, form: number): void => {
		const put = (label: string, target = table): void => {
			const text = normalizeWatchedHeading(label, locale);
			if (!target.has(text)) target.set(text, localDate(date));
		};
		put(formats[form]!.format(date));
		// Some headings keep the full-date grammar but shorten the month:
		// use the locale's own literals and month part, not a word list.
		if (form === 1 || form === 3) {
			const shortMonth = formats[form - 1]!.formatToParts(date).find(part => part.type === "month")?.value;
			if (shortMonth) put(formats[form]!.formatToParts(date)
				.map(part => part.type === "month" ? shortMonth : part.value).join(""), variants);
		}
	};
	if (explicitYear === undefined) {
		// Most recent matching day first. Preserve every old 400-day match,
		// and allow Feb 29 when the last leap day is further back.
		for (let delta = 0; delta < 400; delta += 1) {
			const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - delta, 12);
			for (let form = 0; form < formats.length; form++) add(date, form);
		}
		for (let year = now.getFullYear(); year >= now.getFullYear() - 8; year--) {
			const leapDay = new Date(year, 1, 29, 12);
			if (leapDay.getMonth() !== 1 || localDate(leapDay) > today) continue;
			for (const form of [0, 1]) add(leapDay, form);
			break;
		}
	} else {
		// A heading that explicitly gives its year is not limited to the
		// recent history window. Enumerate only that calendar year.
		for (let delta = 0; delta < 366; delta++) {
			const date: Date = new Date(explicitYear, 11, 31 - delta, 12);
			if (date.getFullYear() !== explicitYear || localDate(date) > today) continue;
			for (let form = 2; form < formats.length; form++) add(date, form);
		}
	}
	// Never remap a label already recognized before adding the new variants.
	for (const [label, date] of variants) if (!table.has(label)) table.set(label, date);
	if (watchedDateTables.size >= 32) watchedDateTables.delete(watchedDateTables.keys().next().value!);
	watchedDateTables.set(key, table);
	return table;
}

function localizedWatchedDate(
	label: string,
	now: Date,
	locale: string,
): string | null {
	try {
		if (!Intl.RelativeTimeFormat.supportedLocalesOf([locale]).length) return null;
		const normalize = (value: string) => normalizeWatchedHeading(value, locale);
		const text = normalize(label);
		const relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
		for (const delta of [0, 1]) {
			if (text === normalize(relative.format(-delta, "day")))
				return localDate(
					new Date(now.getFullYear(), now.getMonth(), now.getDate() - delta),
				);
		}
		const weekdays = (["long", "short"] as const).map(
			(weekday) => new Intl.DateTimeFormat(locale, { weekday }),
		);
		const matches = new Set<string>();
		for (let delta = 1; delta <= 7; delta += 1) {
			const date = new Date(
				now.getFullYear(), now.getMonth(), now.getDate() - delta, 12,
			);
			if (weekdays.some((format) => normalize(format.format(date)) === text))
				matches.add(localDate(date));
		}
		if (matches.size > 0) return matches.size === 1 ? [...matches][0]! : null;
		const recent = watchedDateTable(now, locale).get(text);
		if (recent) return recent;
		// An explicit year must be a unique four-digit token. The generated
		// localized full-date forms still have to match every part of the label.
		const years = [...text.matchAll(/(?:^|[^\d])(\d{4})(?!\d)/g)];
		if (years.length !== 1) return null;
		const year = Number(years[0]![1]);
		if (year < 1000 || year > now.getFullYear()) return null;
		return watchedDateTable(now, locale, year).get(text) ?? null;
	} catch {
		// An absent or invalid browser locale is not evidence of a date.
		return null;
	}
}

export function resolveWatchedDate(
	label: string | null,
	now: Date,
	locale?: string,
): string | null {
	if (!label) return null;
	// A known non-English locale decides the heading on its own. Do not
	// interpret the same word in an unrelated language.
	let knownLocale: string | undefined;
	try {
		if (locale && Intl.DateTimeFormat.supportedLocalesOf([locale]).length)
			knownLocale = Intl.getCanonicalLocales(locale)[0];
	} catch {
		// Invalid or missing locales retain the English compatibility path.
	}
	if (knownLocale && new Intl.Locale(knownLocale).language !== "en")
		return localizedWatchedDate(label, now, knownLocale);
	const text = label.trim().toLowerCase();
	if (text === "today") return localDate(now);
	if (text === "yesterday")
		return localDate(
			new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1),
		);
	const weekdays = [
		"sunday",
		"monday",
		"tuesday",
		"wednesday",
		"thursday",
		"friday",
		"saturday",
	];
	const weekday = weekdays.indexOf(text);
	if (weekday >= 0) {
		const delta = (now.getDay() - weekday + 7) % 7 || 7;
		return localDate(
			new Date(now.getFullYear(), now.getMonth(), now.getDate() - delta),
		);
	}
	// "Dec 12, 2025", also written day first: "12 Dec 2025".
	const match =
		/^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:(?:,\s*|\s+)(\d{4}))?$/.exec(
			text.replace(/^(\d{1,2})\s+([a-z]+)/, "$2 $1"),
		);
	if (!match) return localizedWatchedDate(label, now, knownLocale ?? "en");
	const month = [
		"jan",
		"feb",
		"mar",
		"apr",
		"may",
		"jun",
		"jul",
		"aug",
		"sep",
		"oct",
		"nov",
		"dec",
	].indexOf(match[1]!);
	const year = match[3] ? Number(match[3]) : now.getFullYear();
	const date = new Date(year, month, Number(match[2]));
	if (date.getMonth() !== month || date.getDate() !== Number(match[2]))
		return localizedWatchedDate(label, now, knownLocale ?? "en");
	if (!match[3] && date > now) date.setFullYear(year - 1);
	return localDate(date);
}

function videoFields(video: BrowserVideo) {
	return {
		video_id: video.video_id,
		video_url: video.video_url,
		video_title: video.video_title,
		channel_title: video.channel_title,
		channel_url: video.channel_url,
		duration_text: video.duration_text,
		duration_seconds:
			video.duration_text &&
			/^\d{1,2}(?::\d{2}){1,2}$/.test(video.duration_text)
				? video.duration_text
						.split(":")
						.reduce((seconds, part) => seconds * 60 + Number(part), 0)
				: null,
		thumbnail_url: video.thumbnail_url,
	};
}

export async function hasYoutubeSession(
	page: BrowserCollectContext["page"],
): Promise<boolean> {
	if (
		(await waitForContent(
			page,
			'button#avatar-btn, ytd-topbar-menu-button-renderer #avatar-btn, ytd-masthead button[aria-label*="Account"], a[href*="accounts.google.com/ServiceLogin"]',
		)) !== "content"
	)
		return false;
	return page.evaluate(hasYoutubeSessionOnCurrentPage);
}

/** Reads the authenticated marker after a target page has finished rendering. */
function hasYoutubeSessionOnCurrentPage(): boolean {
	return (
		Boolean(
			document.querySelector(
				'button#avatar-btn, ytd-topbar-menu-button-renderer #avatar-btn, ytd-masthead button[aria-label*="Account"]',
			),
		) && !document.querySelector('a[href*="accounts.google.com/ServiceLogin"]')
	);
}

async function probeYoutubeSession(
	page: BrowserCollectContext["page"],
): Promise<boolean> {
	await page.goto(HOME, { waitUntil: "domcontentloaded" });
	return hasYoutubeSession(page);
}

export async function ensureYoutubeSession(
	args: EnsureSessionArgs,
	timeoutSeconds = 30 * 60,
): Promise<void> {
	if (await probeYoutubeSession(args.page)) return;
	const ready = await manualBrowserLogin({
		assist: args.assist,
		capture: args.capture,
		completeAssistance: args.completeAssistance,
		isProbeSuccessful: (ok) => ok === true,
		message:
			"Sign in to YouTube in the secure browser, then continue. Collection starts once the session is verified.",
		page: args.page,
		probe: () => hasYoutubeSession(args.page),
		readinessProbe: hasYoutubeSession,
		readinessProbeOnHandoffPage: true,
		sendInteraction: args.sendInteraction,
		timeoutSeconds,
	});
	if (!ready) throw new Error("youtube_session_dead");
}

/** Scrolls until the list stops growing, or for at most `rounds` steps. */
async function scroll(
	page: BrowserCollectContext["page"],
	rounds: number,
	selector: string,
	continuationSelector: string,
	settleMilliseconds: number,
): Promise<boolean> {
	let unchangedRounds = 0;
	for (let i = 0; i < rounds; i += 1) {
		const before = await page.locator(selector).count();
		const continuationBefore = await page.locator(continuationSelector).count();
		await page.evaluate((itemSelector) => {
			const scrollable = Array.from(document.querySelectorAll("*"))
				.filter(
					(element) =>
						element.scrollHeight > element.clientHeight + 8 &&
						element.querySelector(itemSelector),
				)
				.sort(
					(a, b) =>
						b.scrollHeight - b.clientHeight - (a.scrollHeight - a.clientHeight),
				)[0];
			if (scrollable) scrollable.scrollBy(0, window.innerHeight * 2);
			else window.scrollBy(0, window.innerHeight * 2);
		}, selector);
		await pausePage(page, settleMilliseconds, "youtube_list_scroll");
		const after = await page.locator(selector).count();
		unchangedRounds = after === before ? unchangedRounds + 1 : 0;
		const continuationAfter = await page.locator(continuationSelector).count();
		if (continuationBefore > 0 && continuationAfter === 0) {
			await pausePage(page, settleMilliseconds, "youtube_list_end_check");
			if ((await page.locator(continuationSelector).count()) === 0) return true;
		}
		if (unchangedRounds >= 2) break;
	}
	return false;
}

const EMPTY_STATE =
	"ytd-message-renderer, yt-message-renderer, ytd-background-promo-renderer";

async function waitForContent(
	page: BrowserCollectContext["page"],
	selector: string,
	options: { playlistIndex?: boolean; timeoutMs?: number } = {},
): Promise<"content" | "empty" | "unreadable"> {
	try {
		const handle = await page.waitForFunction(
			readPageReadiness,
			{
				content: selector,
				empty: EMPTY_STATE,
				playlistIndex: options.playlistIndex ?? false,
			},
			{ timeout: options.timeoutMs ?? 10_000 },
		);
		const state = (await handle.jsonValue()) as "content" | "empty";
		await handle.dispose();
		return state;
	} catch {
		return "unreadable";
	}
}

async function readSwitchAccountEmail(
	page: BrowserCollectContext["page"],
): Promise<string | null> {
	try {
		const opened = await page.evaluate(
			openSwitchAccount as () => ReturnType<typeof openSwitchAccount>,
		);
		if (opened !== true) return null;
		const handle = await page.waitForFunction(
			readGoogleAccountEmail as () => ReturnType<typeof readGoogleAccountEmail>,
			undefined,
			{ timeout: 4_000 },
		);
		const email = (await handle.jsonValue()) as unknown;
		await handle.dispose();
		return typeof email === "string" ? email : null;
	} catch {
		return null;
	}
}

/** Opens the account menu on the home page and reads whose account it is. */
async function readAccountMenu(
	page: BrowserCollectContext["page"],
): Promise<
	ReturnType<typeof readOwnAccount> | "home_not_ready" | "header_unreadable"
> {
	await page.goto(inEnglish(HOME), { waitUntil: "domcontentloaded" });
	const avatar =
		"button#avatar-btn, ytd-topbar-menu-button-renderer #avatar-btn";
	if ((await waitForContent(page, avatar)) !== "content")
		return "home_not_ready";
	await page.locator(avatar).first().click();
	const header = "ytd-active-account-header-renderer";
	if ((await waitForContent(page, header)) !== "content")
		return "header_unreadable";
	return page.evaluate(
		readOwnAccount as () => ReturnType<typeof readOwnAccount>,
	);
}

/**
 * The id of the channel that is signed in, or null when YouTube does not show
 * it. One Google account can hold several channels, each with its own lists,
 * so the channel is what tells two sets of lists apart. The menu links to the
 * channel by its handle, which the person can change, so the id is read from
 * the channel's page.
 */
async function readOwnChannelId(
	page: BrowserCollectContext["page"],
): Promise<string | null> {
	try {
		const account = await readAccountMenu(page);
		if (typeof account === "string" || !account.channel_url) return null;
		await page.goto(inEnglish(account.channel_url), {
			waitUntil: "domcontentloaded",
		});
		if ((await waitForChannelIdentity(page)) !== "content") return null;
		const channel = await page.evaluate(
			readChannelPage as () => ReturnType<typeof readChannelPage>,
		);
		return channel.channel_id;
	} catch {
		return null;
	}
}

async function waitForChannelIdentity(
	page: BrowserCollectContext["page"],
): Promise<"content" | "unreadable"> {
	try {
		const handle = await page.waitForFunction(
			(titleSelector) => {
				const title = Array.from(document.querySelectorAll(titleSelector))
					.map((node) => node.textContent?.trim() ?? "")
					.find(Boolean);
				const hasIdentity = Boolean(
					document.querySelector(
						'link[rel="canonical"][href*="/channel/"], meta[itemprop="channelId"]',
					) || /@[^/?#]+/.test(location.pathname),
				);
				const placeholderTitle =
					/^(?:loading\b|please wait\b|home$|youtube$|channel$)/i.test(
						title ?? "",
					);
				return title && !placeholderTitle && hasIdentity ? true : false;
			},
			CHANNEL_TITLE_SELECTOR,
			{ timeout: 10_000 },
		);
		await handle.dispose();
		return "content";
	} catch {
		return "unreadable";
	}
}

async function waitForChannelAbout(
	page: BrowserCollectContext["page"],
): Promise<"content" | "unreadable"> {
	try {
		const handle = await page.waitForFunction(
			() => {
				const about = document.querySelector(
					"ytd-channel-about-metadata-renderer, yt-about-this-channel-renderer",
				);
				const aboutRoot = about ?? document;
				const text = Array.from(
					aboutRoot.querySelectorAll("yt-formatted-string, span, td, dd"),
				)
					.filter((node) => node.children.length === 0)
					.map((node) => node.textContent?.trim() ?? "")
					.filter((value) => value && !/^(loading|please wait)$/i.test(value));
				const hasJoinedDate = text.some((value) => /^joined\s+/i.test(value));
				const hasStatsInAbout =
					Boolean(about) &&
					text.some(
						(value) => /subscriber|view|video/i.test(value) && /\d/.test(value),
					);
				const hasDescription = Boolean(
					aboutRoot
						.querySelector(
							"#description-container yt-formatted-string, #description yt-formatted-string, #description",
						)
						?.textContent?.trim(),
				);
				return hasJoinedDate || hasStatsInAbout || hasDescription
					? "content"
					: false;
			},
			undefined,
			{ timeout: 10_000 },
		);
		const state = (await handle.jsonValue()) as "content";
		await handle.dispose();
		return state;
	} catch {
		return "unreadable";
	}
}

async function skipUnreadable(
	ctx: BrowserContext,
	stream: string,
	reason: string,
): Promise<void> {
	await ctx.emit({
		type: "SKIP_RESULT",
		stream,
		reason,
		recovery_hint: { action: "retry_by_runtime", retryable: true },
		message: "YouTube content did not appear before the page-read deadline.",
	});
}

/**
 * Reports each stream's failure at most once per run, however many pages of
 * that stream were read.
 */
interface StreamReporter {
	/**
	 * The enumeration end could not be proven: `stream_collection_failed`, once
	 * per stream. Records already read are still emitted, and no finishing
	 * `STATE` follows.
	 */
	fail(stream: string, message?: string): Promise<void>;
	hasFailed(stream: string): boolean;
}

const END_NOT_OBSERVED_MESSAGE =
	"YouTube did not show the end of this list, so the list may be incomplete.";

function createStreamReporter(ctx: BrowserContext): StreamReporter {
	const failed = new Set<string>();
	return {
		hasFailed: (stream) => failed.has(stream),
		async fail(stream, message = END_NOT_OBSERVED_MESSAGE) {
			if (failed.has(stream)) return;
			if (!ctx.reportStreamFailure)
				throw new Error(
					"reportStreamFailure is required to report a failed stream",
				);
			await ctx.reportStreamFailure(stream, message, { retryable: true });
			failed.add(stream);
		},
	};
}

/**
 * Finishes a list that was read to its proven end: deletes the records of
 * entries the person removed since the last such read, and saves the ids for
 * the next one. YouTube hides videos that became unavailable and says so in a
 * page alert; the person did not remove those, so with `mayHideEntries` the
 * missing entries stay stored and stay known.
 *
 * The ids are saved with the channel they were read from. Another channel has
 * other lists, so its ids say nothing about what this person removed. When
 * the channel cannot be read, the saved position stays as it is.
 *
 * Nothing is deleted either when one entry could not be stored: a channel with
 * a new address has a new id, and its old record would be the only one left.
 */
async function finishList(
	ctx: ListContext,
	stream: string,
	ids: ReadonlySet<string>,
	mayHideEntries: boolean,
	emptyProof: Record<string, unknown> = {},
): Promise<void> {
	const cursor = { ...emptyProof };
	let retainedMetadataIds: ReadonlySet<string> | undefined;
	const keepMissing = mayHideEntries || ctx.refusedLists?.has(stream) === true;
	const saved = recordValue(ctx.state?.[stream]);
	const savedIds = Array.isArray(saved?.record_ids) ? saved.record_ids : [];
	if (ctx.canDeleteRecords !== false && ids.size + savedIds.length > 0) {
		const channelId = await ctx.ownChannelId();
		if (channelId === null) {
			if (savedIds.length > 0) {
				cursor.channel_id = saved?.channel_id;
				cursor.record_ids = savedIds;
			}
		} else {
			const missing =
				saved?.channel_id === channelId
					? savedIds.filter(
							(id): id is string => typeof id === "string" && !ids.has(id),
						)
					: [];
			if (!keepMissing)
				for (const id of missing)
					await ctx.emitRecord(stream, { id, [REMOVED]: true });
			const known = keepMissing ? [...ids, ...missing] : [...ids];
			retainedMetadataIds = new Set(known);
			if (known.length > 0) {
				cursor.channel_id = channelId;
				cursor.record_ids = known.sort();
			}
		}
	}
	Object.assign(cursor, ctx.videoMetadata.get(stream)?.fields(retainedMetadataIds));
	if (Object.keys(cursor).length > 0)
		await ctx.emit({ type: "STATE", stream, cursor });
}

async function emitVerifiedEmptyState(
	ctx: ListContext,
	stream: string,
	capturedAt: string,
	mayHideEntries = false,
): Promise<void> {
	await finishList(ctx, stream, new Set(), mayHideEntries, {
		verified_empty_at: capturedAt,
		evidence: "youtube_page_data_empty",
	});
	// A host may replace all it stored with a stream reported whole. That is
	// wrong while YouTube hides entries, and on a host that has no deletions:
	// what it stored can be another channel's.
	if (mayHideEntries || ctx.canDeleteRecords === false) return;
	if (stream === "playlist_items" || stream === "likes")
		await ctx.emit(buildFullScanCoverageMessage(stream, 0));
}

const TRIMMED_ROWS_MAX = 20;

/**
 * The record with null in place of each value that its shape refuses, or null
 * when it needs none, or when the rest cannot be stored either.
 */
function withoutBadValues(
	stream: string,
	record: Record<string, unknown>,
): Record<string, unknown> | null {
	const checked = validateRecord(stream, record);
	if (checked.ok) return null;
	const trimmed = { ...record };
	for (const issue of checked.issues)
		trimmed[String(issue.path).split(".")[0] ?? ""] = null;
	return validateRecord(stream, trimmed).ok ? trimmed : null;
}

type ExhaustionEvidence = {
	readonly kind:
		| "continuation-removed"
		| "explicit-end-marker"
		| "latest-history-response"
		| "page-data-empty"
		| "readable-data"
		| "unproven";
	readonly page: ListEnd | null;
};

interface ListRead<T> {
	readonly items: T[];
	readonly exhausted: boolean;
	readonly evidence: ExhaustionEvidence;
}

function exhaustionEvidence(
	page: ListEnd | null,
	renderedCount: number,
	continuationRemoved: boolean,
	discardedRows = 0,
): ExhaustionEvidence {
	if (
		!page ||
		!enumerationEnded(page, renderedCount, continuationRemoved, discardedRows)
	)
		return { kind: "unproven", page };
	// Only page data that says the list is empty proves zero rows. An end
	// marker or a vanished continuation with no rows can be a failed load.
	if (renderedCount === 0)
		return { kind: page.verifiedEmpty ? "page-data-empty" : "unproven", page };
	if (
		page.latestHistoryResponse?.recognized === true &&
		!page.latestHistoryResponse.hasContinuation
	)
		return { kind: "latest-history-response", page };
	if (page.domHasEndMarker) return { kind: "explicit-end-marker", page };
	if (continuationRemoved) return { kind: "continuation-removed", page };
	if (
		page.dataReadable &&
		!page.dataHasContinuation &&
		!page.domHasContinuation &&
		page.dataItemCount > 0 &&
		renderedCount >= page.dataItemCount
	)
		return { kind: "readable-data", page };
	if (page.verifiedEmpty) return { kind: "page-data-empty", page };
	return {
		kind: "unproven",
		page,
	};
}

async function readSubscriptionsList(
	page: BrowserCollectContext["page"],
	state: "content" | "empty",
): Promise<ListRead<Awaited<ReturnType<typeof readSubscriptions>>[number]>> {
	const selector = "ytd-channel-renderer";
	const continuationRemoved =
		state === "content"
			? await scroll(
					page,
					Number.POSITIVE_INFINITY,
					selector,
					LIST_CONTINUATION_SELECTORS.subscriptions,
					800,
				)
			: false;
	const items =
		state === "empty"
			? []
			: await page.evaluate(
					readSubscriptions as () => ReturnType<typeof readSubscriptions>,
				);
	const pageEnd = await page.evaluate<ListEnd, ListKind>(
		readListEnd,
		"subscriptions",
	);
	const evidence = exhaustionEvidence(
		pageEnd,
		items.length,
		continuationRemoved,
	);
	return {
		items,
		exhausted: evidence.kind !== "unproven",
		evidence,
	};
}

async function readPlaylistIndex(
	page: BrowserCollectContext["page"],
	state: "content" | "empty",
): Promise<ListRead<Awaited<ReturnType<typeof readPlaylistLinks>>[number]>> {
	const selector =
		'ytd-playlist-renderer a[href*="list="], ytd-grid-playlist-renderer a[href*="list="], ytd-compact-playlist-renderer a[href*="list="], yt-lockup-view-model a[href*="list="], a[href*="list="]';
	const continuationRemoved =
		state === "content"
			? await scroll(
					page,
					Number.POSITIVE_INFINITY,
					selector,
					LIST_CONTINUATION_SELECTORS["playlist-index"],
					1_000,
				)
			: false;
	const items =
		state === "empty"
			? []
			: await page.evaluate(
					readPlaylistLinks as () => ReturnType<typeof readPlaylistLinks>,
				);
	const pageEnd = await page.evaluate<
		ListEnd,
		{ kind: ListKind; sessionPresent: boolean }
	>(readListEnd, {
		kind: "playlist-index",
		sessionPresent: await page.evaluate(hasYoutubeSessionOnCurrentPage),
	});
	const evidence = exhaustionEvidence(
		pageEnd,
		items.length,
		continuationRemoved,
	);
	return {
		items,
		exhausted: evidence.kind !== "unproven",
		evidence,
	};
}

interface VideoReadResult extends ListRead<BrowserVideo> {
	readonly verifiedEmpty: boolean;
	readonly partialCheckpointAllowed: boolean;
	/** Stopped by a limit or a dead page: incomplete, not failed. */
	readonly cutShort?: boolean;
	/** The end check a playlist read failed; null when its end was proven. */
	readonly endGap?: ListEndGap | null;
	readonly stopReason?: string;
	readonly scannedCount?: number;
	readonly parsedCount?: number;
	readonly dedupedCount?: number;
	readonly lastAccounted?: BrowserVideo | null;
	readonly checkpointAnchor?: string | null;
	readonly checkpointPosition?: number;
	readonly phase?: "backfill" | "head_reconciliation";
	readonly headAnchorIds?: readonly string[];
	readonly historyDiagnostics?: {
		bootstrapReadable: boolean;
		bootstrapItemCount: number;
		bootstrapHasContinuation: boolean;
		bootstrapTokenCount: number;
		bootstrapRendererCounts: Readonly<Record<string, number>>;
		browseResponseCount: number;
		correlatedResponseCount: number;
		uncorrelatedResponseCount: number;
		non2xxResponseCount: number;
		unrecognizedResponseCount: number;
		latestStatus: number | null;
		latestRecognized: boolean | null;
		latestHasContinuation: boolean | null;
		rowsAtStart: number;
		rowsAtEnd: number;
		scrollRounds: number;
		unchangedRounds: number;
		scrollGeometry: HistoryScrollGeometry | null;
	};
	readonly blocked?: boolean;
	/** The read can save a fully accounted prefix without claiming an end. */
}

/** The list can hold videos that YouTube did not show on the page. */
function mayHideVideos(result: VideoReadResult): boolean {
	return (
		result.evidence.page?.hasAlert === true ||
		result.items.length >= PLAYLIST_VIDEO_LIMIT
	);
}

type HistoryTraversalDiagnostics = NonNullable<
	VideoReadResult["historyDiagnostics"]
>;

function reportHistoryTraversal(history: HistoryTraversalDiagnostics): void {
	connectorDiagnostic("youtube", "history_bootstrap", {
		readable: history.bootstrapReadable,
		items: history.bootstrapItemCount,
		renderer_counts: JSON.stringify(history.bootstrapRendererCounts),
		has_continuation: history.bootstrapHasContinuation,
		tokens: history.bootstrapTokenCount,
	});
	connectorDiagnostic("youtube", "history_browse", {
		total: history.browseResponseCount,
		correlated: history.correlatedResponseCount,
		uncorrelated: history.uncorrelatedResponseCount,
		non_2xx: history.non2xxResponseCount,
		unrecognized: history.unrecognizedResponseCount,
	});
	connectorDiagnostic("youtube", "history_latest", {
		status: history.latestStatus,
		recognized: history.latestRecognized,
		has_continuation: history.latestHasContinuation,
	});
	connectorDiagnostic("youtube", "history_scroll", {
		rows_start: history.rowsAtStart,
		rows_end: history.rowsAtEnd,
		rounds: history.scrollRounds,
		unchanged: history.unchangedRounds,
	});
	connectorDiagnostic("youtube", "history_geometry", {
		container: history.scrollGeometry?.containerFound ?? null,
		height: history.scrollGeometry?.containerHeight ?? null,
		client: history.scrollGeometry?.containerClientHeight ?? null,
		top: history.scrollGeometry?.containerTop ?? null,
		document: history.scrollGeometry?.documentHeight ?? null,
		window: history.scrollGeometry?.windowHeight ?? null,
		scroll_y: history.scrollGeometry?.windowScrollY ?? null,
	});
}

const DATE_KEYS_VERSION = 2;
export type HistoryCursor = {
	version?: 2;
	phase?: "backfill" | "head_reconciliation";
	backfill_anchor_id?: string;
	head_anchor_ids?: string[];
	last_seen_video_id?: string;
	position?: number;
	complete?: boolean;
	/** Raise it when a heading that had no date gets one: its key changes. */
	stable_date_keys?: typeof DATE_KEYS_VERSION;
};

type HistoryPageRequest = {
	readonly mode: "history";
	readonly offset: number;
	readonly limit: number;
};

const readHistoryPageInBrowser = readVideos as unknown as (
	request: HistoryPageRequest,
) => HistoryVideoPage;
const readPlaylistVideosInBrowser = readVideos as unknown as (
	mode: "playlist",
) => BrowserVideo[];
const readListEndInBrowser = readListEnd as unknown as (
	request: ListEndRequest,
) => ListEnd;

function decodeHistoryVideoPage(value: unknown): HistoryVideoPage | null {
	const page = recordValue(value);
	if (
		!page ||
		typeof page.offset !== "number" ||
		typeof page.totalRows !== "number" ||
		!Array.isArray(page.rows)
	)
		return null;
	const rows: Array<BrowserVideo | null> = [];
	for (const row of page.rows) {
		if (row === null) {
			rows.push(null);
			continue;
		}
		const video = recordValue(row);
		if (!video || typeof video.video_url !== "string") return null;
		const stringOrNull = (field: unknown): string | null =>
			typeof field === "string" ? field : null;
		rows.push({
			video_id: stringOrNull(video.video_id),
			video_url: video.video_url,
			video_title: stringOrNull(video.video_title),
			channel_title: stringOrNull(video.channel_title),
			channel_url: stringOrNull(video.channel_url),
			duration_text: stringOrNull(video.duration_text),
			...(video.unavailable === true ? { unavailable: true } : {}),
			thumbnail_url: stringOrNull(video.thumbnail_url),
			watched_date_label: stringOrNull(video.watched_date_label),
			...(typeof video.watched_date_locale === "string"
				? { watched_date_locale: video.watched_date_locale }
				: {}),
			views_text: stringOrNull(video.views_text),
			description: stringOrNull(video.description),
		});
	}
	return { offset: page.offset, totalRows: page.totalRows, rows };
}

type HistoryStreamRecord = (
	video: BrowserVideo,
	position: number,
) => Promise<void>;

type HistoryScrollGeometry = {
	containerFound: boolean;
	containerHeight: number | null;
	containerClientHeight: number | null;
	containerTop: number | null;
	documentHeight: number | null;
	windowHeight: number | null;
	windowScrollY: number | null;
};

async function scrollHistoryOnce(
	page: BrowserCollectContext["page"],
	remainingMs: number,
): Promise<HistoryScrollGeometry> {
	const geometry = (await page.evaluate<HistoryScrollGeometry, string>(
		(itemSelector) => {
			const scrollable = Array.from(document.querySelectorAll("*"))
				.filter(
					(element) =>
						element.scrollHeight > element.clientHeight + 8 &&
						element.querySelector(itemSelector),
				)
				.sort(
					(a, b) =>
						b.scrollHeight - b.clientHeight - (a.scrollHeight - a.clientHeight),
				)[0];
			if (scrollable) scrollable.scrollBy(0, window.innerHeight * 2);
			else window.scrollBy(0, window.innerHeight * 2);
			return {
				containerFound: Boolean(scrollable),
				containerHeight: scrollable?.scrollHeight ?? null,
				containerClientHeight: scrollable?.clientHeight ?? null,
				containerTop: scrollable?.scrollTop ?? null,
				documentHeight: document.documentElement?.scrollHeight ?? null,
				windowHeight: window.innerHeight,
				windowScrollY: window.scrollY,
			};
		},
		"yt-lockup-view-model",
	)) ?? {
		containerFound: false,
		containerHeight: null,
		containerClientHeight: null,
		containerTop: null,
		documentHeight: null,
		windowHeight: null,
		windowScrollY: null,
	};
	await pausePage(
		page,
		Math.max(0, Math.min(HISTORY_SCROLL_WAIT_MS, remainingMs)),
		"youtube_history_scroll",
	);
	return geometry;
}

async function readHistoryVideoList(
	page: BrowserCollectContext["page"],
	url: string,
	capture: BrowserCollectContext["capture"] | undefined,
	cursor: HistoryCursor | undefined,
	emitRecord: HistoryStreamRecord,
	identityForVideo: (video: BrowserVideo) => string,
	deadline: number,
): Promise<VideoReadResult> {
	const responseTracker = new HistoryResponseTracker(page);
	await page.goto(inEnglish(url), {
		waitUntil: "domcontentloaded",
		timeout: HISTORY_PAGE_LOAD_TIMEOUT_MS,
	});
	await pausePage(page, PAGE_HYDRATION_WAIT_MS, "youtube_list_hydration");
	const state = await waitForContent(
		page,
		"ytd-item-section-renderer yt-lockup-view-model, ytd-item-section-renderer ytd-video-renderer",
	);
	if (state === "unreadable") {
		responseTracker.dispose();
		throw new Error("youtube_history_page_unreadable");
	}
	await capture?.captureDom(page, "youtube-watch-history");
	let currentEnd = await page.evaluate(readListEndInBrowser, {
		kind: "history" as const,
		sessionPresent: await page.evaluate(hasYoutubeSessionOnCurrentPage),
		latestHistoryResponse: responseTracker.latest,
	});
	responseTracker.seed(
		currentEnd.historyBootstrapContinuationTokens ?? [],
		currentEnd,
	);
	await responseTracker.flush();
	currentEnd = await page.evaluate(readListEndInBrowser, {
		kind: "history" as const,
		sessionPresent: await page.evaluate(hasYoutubeSessionOnCurrentPage),
		latestHistoryResponse: responseTracker.latest,
	});
	// Every run walks to YouTube's end. After a complete run there is no
	// unfinished backfill to find: a row's identity is its video and watch
	// date, which a later watch can share, so the newest rows of a complete
	// walk prove nothing about the rows below them.
	const rowsSeen = new Set<string>();
	let resumeAnchor =
		cursor?.complete === true
			? null
			: (cursor?.backfill_anchor_id ?? cursor?.last_seen_video_id ?? null);
	// An earlier unresolved key may differ now that dates and labels are stable.
	// Re-read instead of waiting for an old key that can no longer be found.
	if (resumeAnchor?.includes("|unresolved:") && cursor?.stable_date_keys !== DATE_KEYS_VERSION)
		resumeAnchor = null;
	let resumeAnchorFound = resumeAnchor === null;
	let phase: "backfill" | "head_reconciliation" = resumeAnchor
		? "head_reconciliation"
		: "backfill";
	let offset = 0;
	let totalRows = 0;
	let rowsAtStart = 0;
	let scrollRounds = 0;
	let unchangedRounds = 0;
	let lastScrollGeometry: HistoryScrollGeometry | null = null;
	let lastScrollPosition: number | null = null;
	let scannedCount = 0;
	let parsedCount = 0;
	let dedupedCount = 0;
	let lastAccounted: BrowserVideo | null = null;
	let lastAccountedPosition = 0;
	let stopReason = "unproven-end";
	let sourceEnded = false;
	let verifiedEmpty = false;
	let blocked = false;
	let parseGap = false;
	let headAnchorIds: string[] = [];
	let evidence: ExhaustionEvidence = { kind: "unproven", page: null };
	// Identities and continuation tokens are held for the whole run so a
	// long history is neither re-emitted nor loses end evidence; one
	// 50-row parse batch is read at a time. The sync's one time limit yields
	// resumably (see below).
	// No eviction: an identity repeated after any number of distinct rows
	// must not be re-emitted, and distinct watch dates stay distinct.
	const rememberIdentity = (key: string): void => {
		rowsSeen.add(key);
	};

	let stableEnd = false;
	try {
		// The way back and the new reading share the sync's one limit.
		while (true) {
			if (performance.now() >= deadline) {
				stopReason = "time-budget";
				break;
			}
			const request = {
				mode: "history",
				offset,
				limit: HISTORY_READ_BATCH_SIZE,
			} as const;
			const rawBatch: unknown = await page.evaluate(
				readHistoryPageInBrowser,
				request,
			);
			const batch = decodeHistoryVideoPage(rawBatch);
			if (!batch) {
				stopReason = "unreadable-batch";
				parseGap = true;
				break;
			}
			totalRows = batch.totalRows;
			// More is loaded than one sync takes.
			if (offset >= HISTORY_SYNC_ENTRY_LIMIT && offset < totalRows) {
				stopReason = "entry-limit";
				break;
			}
			if (offset === 0) {
				rowsAtStart = batch.totalRows;
				headAnchorIds = batch.rows
					.slice(0, 3)
					.flatMap((video) => (video ? [identityForVideo(video)] : []));
			}
			if (offset >= totalRows) {
				await responseTracker.flush();
				currentEnd = await page.evaluate(readListEndInBrowser, {
					kind: "history" as const,
					sessionPresent: await page.evaluate(hasYoutubeSessionOnCurrentPage),
					latestHistoryResponse: responseTracker.latest,
				});
				if (currentEnd.pageBlocked) {
					blocked = true;
					stopReason = "blocked-page";
					break;
				}
				const latest = currentEnd.latestHistoryResponse;
				if (latest?.repeatedContinuation) {
					stopReason = "continuation-cycle";
					break;
				}
				if (totalRows === 0) {
					const emptyEvidence = exhaustionEvidence(currentEnd, 0, false);
					if (!parseGap && emptyEvidence.kind === "page-data-empty") {
						verifiedEmpty = true;
						sourceEnded = true;
						evidence = emptyEvidence;
						stopReason = "source-end";
						break;
					}
					stopReason = "empty-unproven";
					break;
				}
				// The saved boundary can be below the rows loaded so far: keep
				// scrolling to it. It is missing only once the list ends or stops
				// growing without it.
				const anchorUnreachable =
					!parseGap &&
					resumeAnchor &&
					!resumeAnchorFound &&
					(unchangedRounds >= HISTORY_STALL_ROUNDS ||
						exhaustionEvidence(currentEnd, parsedCount, false).kind !==
							"unproven");
				if (anchorUnreachable) {
					// The saved boundary was deleted or moved out of this traversal.
					// Restart from the head and reconcile every visible row; never treat
					// a missing anchor as permission to skip an unknown prefix.
					resumeAnchor = null;
					resumeAnchorFound = true;
					unchangedRounds = 0;
					phase = "backfill";
					offset = 0;
					parsedCount = 0;
					lastAccounted = null;
					continue;
				}
				// The rendered boundary can stop further scrolling, but the walk
				// cannot prove complete if one of those slots did not parse.
				const end = exhaustionEvidence(
					currentEnd,
					parseGap ? offset : parsedCount,
					false,
				);
				if (parseGap && offset === totalRows && end.kind !== "unproven") {
					stopReason = "parse-gap";
					break;
				}
				if (!parseGap && end.kind !== "unproven" && parsedCount === totalRows) {
					sourceEnded = true;
					evidence = end;
					stopReason = "source-end";
					break;
				}
				if (offset >= HISTORY_SYNC_ENTRY_LIMIT) {
					stopReason = "entry-limit";
					break;
				}
				const remainingMs = deadline - performance.now();
				if (remainingMs <= 0) {
					stopReason = "time-budget";
					break;
				}
				lastScrollGeometry = await scrollHistoryOnce(page, remainingMs);
				if (performance.now() >= deadline) {
					stopReason = "time-budget";
					break;
				}
				const scrollPosition =
					lastScrollGeometry.containerTop ?? lastScrollGeometry.windowScrollY;
				scrollRounds += 1;
				await responseTracker.flush();
				const afterScrollRaw: unknown = await page.evaluate(
					readHistoryPageInBrowser,
					{
						mode: "history" as const,
						offset: 0,
						limit: 1,
					},
				);
				const afterScroll = decodeHistoryVideoPage(afterScrollRaw);
				currentEnd = await page.evaluate(readListEndInBrowser, {
					kind: "history" as const,
					sessionPresent: await page.evaluate(hasYoutubeSessionOnCurrentPage),
					latestHistoryResponse: responseTracker.latest,
				});
				const latestAfterScroll = responseTracker.latest;
				if (currentEnd.pageBlocked) {
					blocked = true;
					stopReason = "blocked-page";
					break;
				}
				if (latestAfterScroll?.repeatedContinuation) {
					stopReason = "continuation-cycle";
					break;
				}
				if (!parseGap && afterScroll && parsedCount === afterScroll.totalRows) {
					const refreshedEnd = exhaustionEvidence(currentEnd, parsedCount, false);
					if (refreshedEnd.kind !== "unproven") {
						sourceEnded = true;
						evidence = refreshedEnd;
						stopReason = "source-end";
						break;
					}
				}
				if (!afterScroll || afterScroll.totalRows <= totalRows) {
					const scrollAdvanced =
						scrollPosition !== null &&
						lastScrollPosition !== null &&
						scrollPosition > lastScrollPosition;
					lastScrollPosition = scrollPosition;
					if (scrollAdvanced) {
						unchangedRounds = 0;
						continue;
					}
					unchangedRounds += 1;
					if (unchangedRounds >= HISTORY_STALL_ROUNDS) {
						// Without the anchor, the top of the loop restarts from the head.
						if (resumeAnchor && !resumeAnchorFound && !parseGap) continue;
						stopReason = "stalled";
						break;
					}
				} else {
					unchangedRounds = 0;
					lastScrollPosition = scrollPosition;
				}
				continue;
			}
			const rows = batch.rows;
			if (rows.length === 0) {
				stopReason = "empty-batch";
				parseGap = true;
				break;
			}
			for (const video of rows) {
				if (performance.now() >= deadline || offset >= HISTORY_SYNC_ENTRY_LIMIT) break;
				if (!video) {
					parseGap = true;
					stopReason = "parse-gap";
					scannedCount += 1;
					offset += 1;
					continue;
				}
				const position = offset;
				const key = identityForVideo(video);
				const matchesResumeAnchor =
					!parseGap &&
					(key === resumeAnchor || videoIdentity(video) === resumeAnchor);
				if (resumeAnchor && !resumeAnchorFound && !matchesResumeAnchor) {
					if (rowsSeen.has(key)) {
						dedupedCount += 1;
					} else {
						rememberIdentity(key);
						await emitRecord(video, position);
					}
					parsedCount += 1;
					scannedCount += 1;
					offset += 1;
					continue;
				}
				const matchingResumeAnchor = matchesResumeAnchor;
				if (matchingResumeAnchor) {
					resumeAnchorFound = true;
					phase = "backfill";
				}
				if (rowsSeen.has(key)) {
					dedupedCount += 1;
				} else {
					rememberIdentity(key);
					await emitRecord(video, position);
				}
				// Before a movable saved identity is found, every observed row belongs
				// to head reconciliation. Upsert the full prefix; never infer delivery
				// from its position above that identity.
				// Preserve the resume checkpoint at the last row before the gap.
				if (!parseGap) {
					lastAccounted = video;
					lastAccountedPosition = position;
				}
				parsedCount += 1;
				scannedCount += 1;
				offset += 1;
			}
		}
		for (let refresh = 0; refresh < 3; refresh += 1) {
			if (performance.now() >= deadline) {
				sourceEnded = false;
				verifiedEmpty = false;
				// A real failure already found is not a budget yield.
				if (!parseGap && stopReason === "source-end") stopReason = "time-budget";
				break;
			}
			await responseTracker.flush();
			if (!responseTracker.allArrivalsProcessed) continue;
			const snapshot = {
				version: responseTracker.version,
				latest: responseTracker.latest,
			};
			currentEnd = await page.evaluate(readListEndInBrowser, {
				kind: "history" as const,
				sessionPresent: await page.evaluate(hasYoutubeSessionOnCurrentPage),
				latestHistoryResponse: snapshot.latest,
			});
			await responseTracker.flush();
			if (
				responseTracker.version === snapshot.version &&
				responseTracker.allArrivalsProcessed
			) {
				stableEnd = true;
				break;
			}
		}
	} catch (error) {
		// A page that dies stops the walk like a limit: its rows are handed over.
		if (!DEAD_PAGE.test(String(error))) throw error;
		stopReason = "page-died";
		sourceEnded = false;
		verifiedEmpty = false;
	}
	responseTracker.dispose();
	blocked ||= currentEnd.pageBlocked;
	if (blocked) {
		stopReason = "blocked-page";
		sourceEnded = false;
	}
	if (sourceEnded) {
		evidence = exhaustionEvidence(currentEnd, parsedCount, false);
		if (
			evidence.kind === "unproven" ||
			(verifiedEmpty && evidence.kind !== "page-data-empty")
		) {
			sourceEnded = false;
			verifiedEmpty = false;
			stopReason = "final-proof-invalidated";
		}
	}
	if ((!stableEnd && !(stopReason in HISTORY_CUT_SHORT)) || !responseTracker.trackingComplete) {
		sourceEnded = false;
		verifiedEmpty = false;
		evidence = { kind: "unproven", page: currentEnd };
		stopReason = responseTracker.trackingComplete
			? "history-evidence-changed-during-final-refresh"
			: "history-response-buffer-overflow";
	}
	const hasSafePrefix = lastAccounted !== null;
	// With no row handed over there is nothing to call "here".
	const cutShort =
		rowsSeen.size > 0 && !blocked && !sourceEnded && !parseGap &&
		stopReason in HISTORY_CUT_SHORT;
	const partialCheckpointAllowed = cutShort && hasSafePrefix;
	return {
		items: [],
		exhausted: sourceEnded && !blocked,
		evidence,
		verifiedEmpty: verifiedEmpty && !blocked,
		partialCheckpointAllowed,
		cutShort,
		blocked,
		stopReason,
		scannedCount,
		parsedCount,
		dedupedCount,
		lastAccounted,
		checkpointAnchor:
			lastAccounted &&
			((stableEnd && responseTracker.trackingComplete) ||
				partialCheckpointAllowed)
				? identityForVideo(lastAccounted)
				: null,
		phase,
		...(lastAccounted ? { checkpointPosition: lastAccountedPosition } : {}),
		headAnchorIds,
		historyDiagnostics: {
			...responseTracker.diagnostics,
			rowsAtStart,
			rowsAtEnd: currentEnd.domItemCount ?? totalRows,
			scrollRounds,
			unchangedRounds,
			scrollGeometry: lastScrollGeometry,
		},
	};
}

/** What a playlist read had done when it stopped, for its failure report. */
interface PlaylistReadProgress {
	rows: number;
	rounds: number;
}

async function readVideoList(
	page: BrowserCollectContext["page"],
	url: string,
	mode: "playlist",
	progress: PlaylistReadProgress,
	capture?: BrowserCollectContext["capture"],
): Promise<VideoReadResult> {
	// End and empty evidence count only from the playlist this read opened.
	const expectedListId = requirePlaylistListId(url);
	await page.goto(inEnglish(url), { waitUntil: "domcontentloaded" });
	await pausePage(page, PAGE_HYDRATION_WAIT_MS, "youtube_list_hydration");
	const state = await waitForContent(
		page,
		"yt-lockup-view-model, ytd-playlist-video-renderer, ytd-playlist-panel-video-renderer",
	);
	if (state === "unreadable")
		throw new Error("youtube_playlist_page_unreadable");
	await capture?.captureDom(
		page,
		url.includes("list=LL") ? "youtube-liked-videos" : "youtube-playlist-items",
	);
	if (state === "empty") {
		const end = await page.evaluate(readListEndInBrowser, {
			kind: "playlist" as const,
			sessionPresent: await page.evaluate(hasYoutubeSessionOnCurrentPage),
			expectedListId,
		});
		const evidence = exhaustionEvidence(end, 0, false);
		return {
			items: [],
			exhausted: evidence.kind !== "unproven",
			evidence,
			verifiedEmpty: evidence.kind === "page-data-empty",
			partialCheckpointAllowed: false,
			endGap:
				listEndGap(end, 0) ??
				(evidence.kind === "unproven" ? "no_end_proof" : null),
		};
	}
	const seen = new Set<string>();
	const out: BrowserVideo[] = [];
	// Rows, not videos: a playlist can hold one video more than once, and the
	// page's own counts are rows.
	let rowsRead = 0;
	let continuationRemoved = false;
	let noChangeRounds = 0;
	const selector =
		"yt-lockup-view-model, ytd-playlist-video-renderer, ytd-playlist-panel-video-renderer";
	// No fixed scroll budget: the read runs until two reads in a row add no
	// row. Each read that continues adds at least one new row, so a
	// finite playlist ends the loop and a long one is read to its end. Only
	// YouTube's own end evidence below makes the read complete.
	for (;;) {
		const previousCount = rowsRead;
		const batch = await page.evaluate(readPlaylistVideosInBrowser, mode);
		for (const video of batch) {
			const key = videoIdentity(video);
			if (!seen.has(key)) {
				seen.add(key);
				out.push(video);
			}
		}
		rowsRead = Math.max(rowsRead, batch.length);
		progress.rows = rowsRead;
		noChangeRounds = rowsRead === previousCount ? noChangeRounds + 1 : 0;
		if (noChangeRounds >= 2) break;
		continuationRemoved =
			(await scroll(
				page,
				1,
				selector,
				LIST_CONTINUATION_SELECTORS.playlist,
				1_500,
			)) || continuationRemoved;
		progress.rounds += 1;
	}
	if (out.length === 0) throw new Error("youtube_video_parse_mismatch");
	const pageEnd = await page.evaluate(readListEndInBrowser, {
		kind: "playlist" as const,
		sessionPresent: await page.evaluate(hasYoutubeSessionOnCurrentPage),
		expectedListId,
	});
	await capture?.captureDom(
		page,
		url.includes("list=LL")
			? "youtube-liked-videos-after-scroll"
			: "youtube-playlist-items-after-scroll",
	);
	const evidence = exhaustionEvidence(pageEnd, rowsRead, continuationRemoved);
	return {
		items: out,
		exhausted: evidence.kind !== "unproven",
		evidence,
		verifiedEmpty: false,
		partialCheckpointAllowed: false,
		endGap: listEndGap(pageEnd, rowsRead, continuationRemoved),
	};
}

/**
 * Why a playlist read (playlist items, likes, Watch Later) failed. Each code
 * names one branch, so a run log says where the read stopped.
 */
type PlaylistReadFailureCode =
	| "page_unreadable"
	| "empty_not_proven"
	| "rows_unparsed"
	| "no_growth_without_end"
	| "read_threw";

const PLAYLIST_READ_FAILURE_TEXT: Record<
	PlaylistReadFailureCode,
	(list: string, rows: number, rounds: number) => string
> = {
	page_unreadable: (list) =>
		`YouTube list ${list} did not show its videos before the page-read deadline.`,
	empty_not_proven: (list) =>
		`YouTube list ${list} showed no videos but did not confirm that it is empty.`,
	rows_unparsed: (list) =>
		`YouTube list ${list} showed videos that the connector could not read.`,
	no_growth_without_end: (list, rows, rounds) =>
		`YouTube list ${list} stopped loading videos after ${rows} (${rounds} scroll steps) but did not show the end of the list.`,
	read_threw: (list, rows, rounds) =>
		`Reading YouTube list ${list} failed after ${rows} videos (${rounds} scroll steps).`,
};

/**
 * Report one failed playlist read: a retryable stream failure whose message
 * starts with the stream and code, and one run-log line with the list id and
 * counts. No titles or other row content.
 */
async function reportPlaylistReadFailure(
	streams: StreamReporter,
	stream: string,
	list: string,
	code: PlaylistReadFailureCode,
	progress: PlaylistReadProgress,
	end: ListEndGap | null,
): Promise<void> {
	// One line per failed read, kept within the phone host's line budget.
	connectorDiagnostic("youtube", "list_failed", {
		list,
		code,
		rows: progress.rows,
		end: end ?? undefined,
	});
	await streams.fail(
		stream,
		`${stream}_${code}: ${PLAYLIST_READ_FAILURE_TEXT[code](list, progress.rows, progress.rounds)}`,
	);
}

function playlistReadErrorCode(error: unknown): PlaylistReadFailureCode {
	const message = error instanceof Error ? error.message : "";
	if (message === "youtube_playlist_page_unreadable") return "page_unreadable";
	if (message === "youtube_video_parse_mismatch") return "rows_unparsed";
	return "read_threw";
}

function readWatchHistoryList(
	page: BrowserCollectContext["page"],
	url: string,
	capture?: BrowserCollectContext["capture"],
	historyCursor?: HistoryCursor,
	emitRecord?: HistoryStreamRecord,
	identityForVideo?: (video: BrowserVideo) => string,
	deadline = performance.now() + HISTORY_SYNC_LIMIT_MS,
): Promise<VideoReadResult> {
	return readHistoryVideoList(
		page,
		url,
		capture,
		historyCursor,
		emitRecord ?? (async () => undefined),
		identityForVideo ?? videoIdentity,
		deadline,
	);
}

async function readableVideos(
	ctx: BrowserContext,
	streams: StreamReporter,
	url: string,
	stream: string,
	historyCursor?: HistoryCursor,
	historyRecord?: HistoryStreamRecord,
	historyIdentityForVideo?: (video: BrowserVideo) => string,
	historyDeadline?: number,
): Promise<VideoReadResult | null> {
	if (stream !== "watch_history")
		return readablePlaylistVideos(ctx, streams, url, stream);
	try {
		const result = await readWatchHistoryList(
			ctx.page,
			url,
			ctx.capture,
			historyCursor,
			historyRecord,
			historyIdentityForVideo,
			historyDeadline,
		);
		// The caller decides whether a budget stop actually moved a valid place.
		return result;
	} catch (error) {
		const preciseReason =
			error instanceof Error &&
			/^youtube_(?:history|playlist)_page_unreadable$/.test(error.message)
				? error.message
				: undefined;
		await streams.fail(stream, preciseReason);
		return null;
	}
}

async function readablePlaylistVideos(
	ctx: BrowserContext,
	streams: StreamReporter,
	url: string,
	stream: string,
): Promise<VideoReadResult | null> {
	const list = new URL(url).searchParams.get("list") ?? "unknown";
	const progress: PlaylistReadProgress = { rows: 0, rounds: 0 };
	try {
		const result = await readVideoList(
			ctx.page,
			url,
			"playlist",
			progress,
			ctx.capture,
		);
		if (!result.exhausted)
			await reportPlaylistReadFailure(
				streams,
				stream,
				list,
				result.items.length === 0
					? "empty_not_proven"
					: "no_growth_without_end",
				progress,
				result.endGap ?? "no_end_proof",
			);
		return result;
	} catch (error) {
		await reportPlaylistReadFailure(
			streams,
			stream,
			list,
			playlistReadErrorCode(error),
			progress,
			null,
		);
		return null;
	}
}

type BrowserContext = Pick<
	BrowserCollectContext,
	| "page"
	| "requested"
	| "collectionMode"
	| "emitRecord"
	| "emit"
	| "progress"
	| "reportStreamFailure"
	| "isRecordSelected"
> & {
	replacesLists?: BrowserCollectContext["replacesLists"];
	dropsPlaceBesideNotice?: BrowserCollectContext["dropsPlaceBesideNotice"];
	state?: BrowserCollectContext["state"];
	capture?: BrowserCollectContext["capture"];
	/** False on a host that can only add records (the phone). */
	canDeleteRecords?: boolean;
};

/** What finishing a list needs, with the signed-in channel read once a run. */
type ListContext = BrowserContext & {
	ownChannelId: () => Promise<string | null>;
	/** Lists of which one entry of this run could not be stored. */
	refusedLists?: ReadonlySet<string>;
	videoMetadata: ReadonlyMap<string, ReturnType<typeof openVideoMetadataMemory>>;
};

async function emitCoverageProgress(
	ctx: Pick<BrowserContext, "progress">,
	connector: "youtube",
	facts: Iterable<CoverageFact>,
): Promise<void> {
	const sorted = [...facts].sort((a, b) => a.stream.localeCompare(b.stream));
	// One diagnostic line per stream keeps each line under the helper's length
	// bound. The facts are the ones the old JSON PROGRESS carried.
	for (const fact of sorted) {
		connectorDiagnostic(connector, "coverage", { ...fact });
	}
	const saved = sorted.reduce((sum, fact) => sum + fact.emitted_count, 0);
	const history = sorted.find((fact) => fact.stream === "watch_history");
	if (history?.incomplete) {
		// A stop that has its own sentence is not named again by its code.
		const why = HISTORY_CUT_SHORT[history.stop_reason ?? ""]
			? ""
			: `${history.stop_reason ?? "unproven"}; `;
		await ctx.progress(
			`YouTube: ${saved} items saved; watch history incomplete (${why}${history.parsed_count ?? 0} rows parsed, ${history.deduped_count ?? 0} repeated rows).`,
		);
		return;
	}
	await ctx.progress(
		`Finished YouTube: ${saved} ${saved === 1 ? "item" : "items"} saved`,
	);
}

/** Exported so fixture/protocol tests can run without launching a browser. */
export async function collectYoutubeBrowser(
	ctx: BrowserContext,
): Promise<void> {
	const capturedAt = new Date().toISOString();
	// The other streams are read first, and their time counts too.
	const historyDeadline = performance.now() + HISTORY_SYNC_LIMIT_MS;
	const { page, requested } = ctx;
	const streams = createStreamReporter(ctx);
	const refusedLists = new Set<string>();
	const failPlaylistStreams = async (code: string, message: string) => {
		for (const stream of ["playlists", "playlist_items"])
			if (requested.has(stream))
				await streams.fail(stream, `${stream}_${code}: ${message}`);
	};
	const coverage = new Map<string, CoverageFact>(
		[...requested.keys()].map((stream) => [
			stream,
			{
				stream,
				requested: true,
				source: "browser",
				emitted_count: 0,
				time_range_requested: Boolean(requested.get(stream)?.time_range),
			},
		]),
	);
	const emit = async (stream: string, record: Record<string, unknown>) => {
		const fact = coverage.get(stream);
		if (fact) fact.emitted_count += 1;
		if (!validateRecord(stream, record).ok) refusedLists.add(stream);
		await ctx.emitRecord(stream, record);
	};
	const videoMetadata = new Map(
		["playlist_items", "likes", "watch_later", "watch_history"].map(stream => [
			stream, openVideoMetadataMemory(ctx.state?.[stream], stream === "watch_history" ? "desktop_history" : "list"),
		]),
	);
	const emitVideo = async (stream: string, video: BrowserVideo, record: Record<string, unknown>) => {
		const memory = videoMetadata.get(stream)!;
		const id = String(record.id);
		if (memory.hold(id, video)) return;
		await emit(stream, record);
		if (validateRecord(stream, record).ok && ctx.isRecordSelected?.(stream, record) !== false)
			memory.delivered(id, video);
	};
	let channelId: string | null | undefined;
	const lists: ListContext = {
		...ctx,
		refusedLists,
		videoMetadata,
		ownChannelId: async () => {
			if (channelId !== undefined) return channelId;
			channelId = await readOwnChannelId(page);
			if (channelId === null)
				await ctx.progress(
					"YouTube did not show which channel is signed in, so entries you removed there stay saved here.",
				);
			return channelId;
		},
	};
	if (requested.has("profile")) {
		let record: Record<string, unknown> | undefined;
		let output: (() => Promise<void>) | undefined;
		try {
			const account = await readAccountMenu(page);
			if (account === "home_not_ready") {
				output = () =>
					skipUnreadable(ctx, "profile", "youtube_profile_home_not_ready");
			} else if (account === "header_unreadable") {
				output = () =>
					skipUnreadable(
						ctx,
						"profile",
						"youtube_profile_account_header_unreadable",
					);
			} else {
				// The avatar menu itself does not show the email on current YouTube;
				// the Switch account view does, in the signed-in account's header.
				const own = {
					...account,
					email: account.email ?? (await readSwitchAccountEmail(page)),
				};
				if (!own.channel_url) {
					if (own.email) {
						record = {
							id: own.email,
							channel_id: null,
							channel_url: null,
							title: null,
							handle: null,
							...(own.email ? { email: own.email } : {}),
							joined_at: null,
							avatar_url: null,
							description: null,
							country: null,
							subscriber_count: null,
							view_count: null,
							video_count: null,
						};
					} else {
						output = () =>
							ctx.emit({
								type: "SKIP_RESULT",
								stream: "profile",
								reason: "youtube_profile_channel_link_unavailable",
								recovery_hint: {
									action: "retry_by_runtime",
									retryable: true,
								},
								message:
									"The signed-in account header did not expose an own-channel link.",
							});
					}
				} else {
					await page.goto(inEnglish(own.channel_url), {
						waitUntil: "domcontentloaded",
					});
					const channelState = await waitForChannelIdentity(page);
					if (channelState !== "content") {
						output = () =>
							skipUnreadable(
								ctx,
								"profile",
								"youtube_profile_channel_page_unreadable",
							);
					} else {
						const channel = await page.evaluate(
							readChannelPage as () => ReturnType<typeof readChannelPage>,
						);
						channelId = channel.channel_id ?? undefined;
						let about: ReturnType<typeof readChannelAbout> | null = null;
						let aboutUnreadable = false;
						try {
							await page.goto(
								inEnglish(`${own.channel_url.replace(/\/$/, "")}/about`),
								{ waitUntil: "domcontentloaded" },
							);
							const aboutState = await waitForChannelAbout(page);
							if (aboutState === "unreadable") {
								output = () =>
									skipUnreadable(
										ctx,
										"profile",
										"youtube_profile_about_page_unreadable",
									);
								aboutUnreadable = true;
							} else if (aboutState === "content")
								about = await page.evaluate(
									readChannelAbout as () => ReturnType<
										typeof readChannelAbout
									>,
								);
						} catch {
							output = () =>
								skipUnreadable(
									ctx,
									"profile",
									"youtube_profile_about_page_unreadable",
								);
							aboutUnreadable = true;
						}
						if (!aboutUnreadable) {
							record = {
								id: channel.channel_id ?? own.channel_url,
								channel_id: channel.channel_id,
								channel_url: own.channel_url,
								title: channel.title,
								handle: channel.handle,
								...(own.email ? { email: own.email } : {}),
								joined_at: about?.joined_at ?? null,
								avatar_url: channel.avatar_url,
								description: about?.description ?? null,
								country: about?.country ?? null,
								subscriber_count: parseCount(about?.subscriber_count_text),
								view_count: parseCount(about?.view_count_text),
								video_count: parseCount(about?.video_count_text),
							};
						}
					}
				}
			}
		} catch (error) {
			// A closed browser cannot serve any of the remaining streams.
			if ("isClosed" in page && page.isClosed()) throw error;
			output = () =>
				streams.fail(
					"profile",
					"YouTube profile navigation or parsing failed.",
				);
		}
		// Do not turn a failed output write into a recoverable page read.
		if (record) await emit("profile", record);
		else await output?.();
	}
	if (requested.has("subscriptions")) {
		try {
			await page.goto(inEnglish(`${HOME}feed/channels`), {
				waitUntil: "domcontentloaded",
			});
			await pausePage(page, PAGE_HYDRATION_WAIT_MS, "youtube_list_hydration");
			const state = await waitForContent(page, "ytd-channel-renderer");
			await ctx.capture?.captureDom(page, "youtube-subscriptions");
			if (state === "unreadable")
				await streams.fail(
					"subscriptions",
					"YouTube did not expose readable subscription cards.",
				);
			else {
				const result = await readSubscriptionsList(page, state);
				await ctx.capture?.captureDom(
					page,
					"youtube-subscriptions-after-scroll",
				);
				const subscriptions = result.items;
				if (state === "content" && subscriptions.length === 0) {
					await streams.fail(
						"subscriptions",
						"YouTube showed subscription content, but the connector could not parse any channel cards.",
					);
				} else if (state === "empty") {
					if (result.evidence.kind === "page-data-empty")
						await emitVerifiedEmptyState(
							lists,
							"subscriptions",
							capturedAt,
							result.evidence.page?.hasAlert,
						);
					else await streams.fail("subscriptions");
				} else if (!result.exhausted) {
					await streams.fail("subscriptions");
				}
				for (const channel of subscriptions)
					await emit("subscriptions", {
						id: channel.channel_url,
						channel_id: channel.channel_id,
						channel_title: channel.channel_title,
						channel_url: channel.channel_url,
						handle: channel.handle,
						avatar_url: channel.avatar_url,
						subscriber_count: parseCount(channel.subscriber_count_text),
						...(channel.subscriber_count_text
							? { subscriber_count_text: channel.subscriber_count_text }
							: {}),
						description: channel.description,
						is_verified: channel.is_verified,
						notifications: channel.notifications,
					});
				if (subscriptions.length > 0 && !streams.hasFailed("subscriptions"))
					await finishList(
						lists,
						"subscriptions",
						new Set(subscriptions.map((channel) => channel.channel_url)),
						result.evidence.page?.hasAlert === true,
					);
			}
		} catch {
			await streams.fail("subscriptions");
		}
	}
	let playlistLinks: Array<{ id: string; url: string }> = [];
	let playlistIndexReadable = true;
	let playlistIndexVerifiedEmpty = false;
	let playlistItemsEmptyProven = false;
	let playlistIndexMayHideEntries = false;
	let playlistItemsMayBeHidden = false;
	const playlistItemIds = new Set<string>();
	if (requested.has("playlists") || requested.has("playlist_items")) {
		try {
			await page.goto(inEnglish(`${HOME}feed/playlists`), {
				waitUntil: "domcontentloaded",
			});
			await pausePage(page, PAGE_HYDRATION_WAIT_MS, "youtube_list_hydration");
			const state = await waitForContent(page, 'a[href*="list="]', {
				playlistIndex: true,
			});
			await ctx.capture?.captureDom(page, "youtube-playlist-index");
			if (state === "unreadable") {
				playlistIndexReadable = false;
				await failPlaylistStreams(
					"playlist_index_unreadable",
					"YouTube did not expose a readable playlist index.",
				);
			} else {
				const result = await readPlaylistIndex(page, state);
				await ctx.capture?.captureDom(
					page,
					"youtube-playlist-index-after-scroll",
				);
				playlistLinks = result.items;
				playlistItemsEmptyProven = result.exhausted;
				playlistIndexMayHideEntries = result.evidence.page?.hasAlert === true;
				playlistItemsMayBeHidden = playlistIndexMayHideEntries;
				for (const stream of ["playlists", "playlist_items"]) {
					if (!requested.has(stream)) continue;
					if (
						result.items.length === 0 &&
						result.evidence.kind === "page-data-empty"
					) {
						playlistIndexVerifiedEmpty = true;
					} else if (playlistLinks.length === 0) {
						playlistIndexReadable = false;
						await streams.fail(
							stream,
							`${stream}_playlist_index_unparsed: YouTube showed playlist index content, but the connector could not parse any playlist links.`,
						);
					} else if (!result.exhausted)
						await streams.fail(
							stream,
							`${stream}_playlist_index_end_not_proven: YouTube did not show the end of the playlist index, so the list may be incomplete.`,
						);
				}
			}
		} catch {
			playlistIndexReadable = false;
			await failPlaylistStreams(
				"playlist_index_read_threw",
				"YouTube playlist index navigation or parsing failed.",
			);
		}
	}
	if (
		playlistIndexReadable &&
		(requested.has("playlists") || requested.has("playlist_items"))
	) {
		for (const playlist of playlistLinks) {
			if (requested.has("playlists")) {
				try {
					await page.goto(inEnglish(playlist.url), {
						waitUntil: "domcontentloaded",
					});
					if (
						(await waitForContent(
							page,
							"yt-dynamic-text-view-model h1 span, .yt-page-header-view-model__page-header-title h1 span, h1#title, h1 yt-formatted-string",
						)) !== "content"
					) {
						await streams.fail(
							"playlists",
							`YouTube playlist ${playlist.id} did not expose readable header details.`,
						);
					} else {
						const header = await page.evaluate(
							readPlaylistHeader as () => ReturnType<typeof readPlaylistHeader>,
						);
						await emit("playlists", {
							id: playlist.id,
							url: playlist.url,
							title: header.title,
							owner: header.owner,
							owner_url: header.owner_url,
							visibility: header.visibility,
							video_count: parseCount(header.video_count_text),
							view_count: /no views/i.test(header.view_count_text ?? "")
								? 0
								: parseCount(header.view_count_text),
						});
					}
				} catch {
					await streams.fail(
						"playlists",
						`YouTube playlist ${playlist.id} header navigation or parsing failed.`,
					);
				}
			}
			if (requested.has("playlist_items")) {
				try {
					const result = await readableVideos(
						ctx,
						streams,
						playlist.url,
						"playlist_items",
					);
					playlistItemsEmptyProven =
						playlistItemsEmptyProven &&
						result !== null &&
						result.exhausted &&
						result.items.length === 0;
					if (result) {
						playlistItemsMayBeHidden ||= mayHideVideos(result);
						for (const video of result.items) {
							const id = await youtubeRecordId(
								`playlist_item|${playlist.id}|${videoIdentity(video)}`,
							);
							playlistItemIds.add(id);
							await emitVideo("playlist_items", video, {
								id,
								playlist_id: playlist.id,
								...videoFields(video),
							});
						}
					}
				} catch {
					playlistItemsEmptyProven = false;
					await streams.fail(
						"playlist_items",
						`playlist_items_record_emit_threw: YouTube playlist ${playlist.id} items could not be saved.`,
					);
				}
			}
		}
	}
	if (playlistIndexVerifiedEmpty) {
		for (const stream of ["playlists", "playlist_items"])
			if (requested.has(stream))
				await emitVerifiedEmptyState(
					lists,
					stream,
					capturedAt,
					playlistIndexMayHideEntries,
				);
	} else {
		if (
			requested.has("playlists") &&
			playlistLinks.length > 0 &&
			!streams.hasFailed("playlists")
		)
			await finishList(
				lists,
				"playlists",
				new Set(playlistLinks.map((playlist) => playlist.id)),
				playlistIndexMayHideEntries,
			);
		if (playlistItemIds.size > 0 && !streams.hasFailed("playlist_items"))
			await finishList(
				lists,
				"playlist_items",
				playlistItemIds,
				playlistItemsMayBeHidden,
			);
	}
	if (
		!playlistIndexVerifiedEmpty &&
		playlistIndexReadable &&
		playlistItemsEmptyProven &&
		requested.has("playlist_items")
	)
		await emitVerifiedEmptyState(
			lists,
			"playlist_items",
			capturedAt,
			playlistItemsMayBeHidden,
		);
	for (const [stream, list] of [
		["likes", "LL"],
		["watch_later", "WL"],
	] as const) {
		if (!requested.has(stream)) continue;
		const result = await readableVideos(
			ctx,
			streams,
			`${HOME}playlist?list=${list}`,
			stream,
		);
		if (!result) continue;
		const ids = new Set<string>();
		for (const video of result.items) {
			const id = await youtubeRecordId(`${stream}|${videoIdentity(video)}`);
			ids.add(id);
			await emitVideo(stream, video, { id, ...videoFields(video) });
		}
		if (result.verifiedEmpty)
			await emitVerifiedEmptyState(
				lists,
				stream,
				capturedAt,
				mayHideVideos(result),
			);
		else if (result.exhausted)
			await finishList(lists, stream, ids, mayHideVideos(result));
	}
	if (requested.get("watch_history")?.time_range) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: "watch_history",
			reason: "scope_not_supported",
			message:
				"Watch history provides dates without watch times, so a time_range cannot be applied.",
			recovery_hint: { action: "not_retriable", retryable: false },
		});
	} else if (requested.has("watch_history")) {
		const priorCursor =
			ctx.collectionMode === "full_refresh"
				? undefined
				: (ctx.state?.watch_history as HistoryCursor | undefined);
		const readBrowserDate = () => {
			const now = new Date();
			return [now.getFullYear(), now.getMonth(), now.getDate()];
		};
		// A page that died in an earlier list: the history is then named as not read.
		const browserDate = await page.evaluate(readBrowserDate).catch(() => null);
		const dateReference =
			Array.isArray(browserDate) && browserDate.length === 3
				? new Date(browserDate[0]!, browserDate[1]!, browserDate[2]!, 12)
				: new Date(capturedAt);
		const memory = videoMetadata.get("watch_history")!;
		let unresolvedDateCount = 0;
		let refusedHistoryCount = 0;
		let trimmedHistoryCount = 0;
		let readHistoryCount = 0;
		const result = await readableVideos(
			ctx,
			streams,
			`${HOME}feed/history`,
			"watch_history",
			priorCursor,
			async (video, position) => {
				readHistoryCount += 1;
				if (readHistoryCount % HISTORY_PROGRESS_ROWS === 0)
					await ctx.progress(
						`YouTube: ${readHistoryCount} watch history items read`,
						{ stream: "watch_history", count: readHistoryCount },
					);
				const watchedDate = resolveWatchedDate(
					video.watched_date_label ?? null,
					dateReference,
					video.watched_date_locale,
				);
				if (!watchedDate) unresolvedDateCount += 1;
				const key = historyIdentity(video, dateReference);
				const id = await youtubeRecordId(`history|${key}`);
				if (memory.hold(id, video, key)) return;
				let record: Record<string, unknown> = {
					id,
					position,
					watched_date: watchedDate,
					watched_date_label: video.watched_date_label ?? null,
					video_id: video.video_id,
					video_url: video.video_url,
					video_title: video.video_title,
					channel_title: video.channel_title,
					channel_url: video.channel_url,
					view_count: parseCount(video.views_text),
					views_text: video.views_text ?? null,
					description: video.description,
				};
				// One value that cannot be stored must not cost the row, nor hold
				// the older history back. Many of them mean that YouTube changed.
				const trimmed = withoutBadValues("watch_history", record);
				if (trimmed && trimmedHistoryCount < TRIMMED_ROWS_MAX) {
					trimmedHistoryCount += 1;
					record = trimmed;
				}
				if (!validateRecord("watch_history", record).ok) {
					refusedHistoryCount += 1;
					await ctx.emitRecord("watch_history", record);
					return;
				}
				await ctx.emitRecord("watch_history", record);
				// One outside the owner's choice is read, but not stored and not a
				// fault: with a start date set, most of a long history is outside.
				if (ctx.isRecordSelected?.("watch_history", record) === false) return;
				memory.delivered(id, video);
				const fact = coverage.get("watch_history");
				if (fact) fact.emitted_count += 1;
			},
			(video) => historyIdentity(video, dateReference),
			historyDeadline,
		);
		if (result) {
			const fact = coverage.get("watch_history");
			const priorAnchor = priorCursor?.complete === true ? null :
				(priorCursor?.backfill_anchor_id ?? priorCursor?.last_seen_video_id ?? null);
			const moved = result.checkpointAnchor && result.checkpointAnchor !== priorAnchor &&
				(!result.lastAccounted || videoIdentity(result.lastAccounted) !== priorAnchor);
			// A stop by a limit or a dead page does not fail the sync: the desktop app
			// would then store no list, and lose the new watches on every sync.
			const cutShort = result.cutShort === true &&
				(result.historyDiagnostics?.non2xxResponseCount ?? 0) === 0;
			// "The next sync continues" is said only of a time limit that moved the
			// place. A refused row is told by itself and holds the position below.
			const deferred = cutShort && result.stopReason === "time-budget" &&
				moved && result.partialCheckpointAllowed && refusedHistoryCount === 0 &&
				(result.historyDiagnostics?.unrecognizedResponseCount ?? 0) === 0;
			if (!result.exhausted && !cutShort) {
				await streams.fail("watch_history");
			} else if (cutShort && !deferred) {
				// No ids are noted: each sync reads from the newest entry anyway.
				for (const said of notedMissing({
					// The desktop app before 0.20.0 ignores short counts and would
					// show the list as complete, so it gets the notice.
					ctx: { ...ctx, replacesLists: ctx.replacesLists || ctx.dropsPlaceBesideNotice },
					considered: (result.parsedCount ?? 0) + 1,
					covered: result.parsedCount ?? 0,
					message: HISTORY_CUT_SHORT[result.stopReason!]!,
					reason: "run_cap_deferred",
					stream: "watch_history",
					notedInState: true,
				})) await ctx.emit(said);
			}
			if (trimmedHistoryCount > 0) {
				await ctx.progress(
					`YouTube: ${trimmedHistoryCount} watch history entries had a value that could not be stored. They were saved without that value.`,
					{ stream: "watch_history" },
				);
			}
			if (unresolvedDateCount > 0) {
				await ctx.progress(
					`YouTube: ${unresolvedDateCount} watch history date labels could not be read; those videos have no inferred watch date.`,
					{ stream: "watch_history" },
				);
			}
			if (fact) {
				fact.enumerated_count = result.scannedCount ?? 0;
				fact.parsed_count = result.parsedCount ?? 0;
				fact.deduped_count = result.dedupedCount ?? 0;
				if (result.stopReason) fact.stop_reason = result.stopReason;
				fact.incomplete = !result.exhausted;
				fact.next_checkpoint = result.checkpointAnchor
					? await youtubeRecordId(result.checkpointAnchor)
					: null;
				fact.unresolved_date_count = unresolvedDateCount;
				if (unresolvedDateCount > 0 || refusedHistoryCount > 0) fact.incomplete = true;
				if (result.historyDiagnostics)
					reportHistoryTraversal(result.historyDiagnostics);
			}
			if (result.verifiedEmpty) {
				await emitVerifiedEmptyState(lists, "watch_history", capturedAt);
			} else if (
				!result.blocked && refusedHistoryCount === 0 &&
				// A walk that stopped early replaces a complete cursor with a
				// complete: false resume cursor: it proved nothing complete.
				// A cut walk that did not get back to the saved place keeps that
				// place and still saves what it sent, so that a video that goes
				// private later does not replace its stored title.
				(result.exhausted || result.checkpointAnchor || (result.cutShort && priorCursor))
			) {
				// The walk is whole when its end is proven. A row without a readable
				// date is counted above and does not make the next sync look for it.
				const complete = result.exhausted;
				const evidence = result.exhausted
					? result.evidence.kind
					: result.cutShort
						? "youtube_history_budget_yield"
						: "youtube_history_safe_prefix_before_gap";
				await ctx.emit({
					type: "STATE",
					stream: "watch_history",
					cursor: {
						...memory.fields(),
						version: 2,
						scope: "watch_history",
						phase: complete
							? "head_reconciliation"
							: (result.phase ?? "backfill"),
						backfill_anchor_id:
							result.checkpointAnchor ??
							priorCursor?.backfill_anchor_id ??
							priorCursor?.last_seen_video_id,
						...(result.checkpointAnchor?.includes("|unresolved:") ||
							(!result.checkpointAnchor && priorCursor?.stable_date_keys === DATE_KEYS_VERSION)
							? { stable_date_keys: DATE_KEYS_VERSION }
							: {}),
						position: result.checkpointPosition ?? priorCursor?.position ?? 0,
						head_anchor_ids:
							result.headAnchorIds ?? priorCursor?.head_anchor_ids ?? [],
						complete,
						stop_reason: result.stopReason,
						evidence,
					},
				});
				if (deferred) await ctx.emit(moreToCome({
					stream: "watch_history",
					boundary: "watch_history",
					reason: "watch_history_deferred",
					message: "This sync reached its time limit. Not all of your watch history was read.",
					positionSaved: true,
					read: fact?.emitted_count ?? 0,
				}));
			}
		}
	}
	await emitCoverageProgress(ctx, "youtube", coverage.values());
}

export const youtubeConnectorConfig = {
	name: "youtube",
	validateRecord,
	browser: { profileName: "youtube" },
	ensureSession: ensureYoutubeSession,
	probeSession: async ({ page }) => probeYoutubeSession(page),
	probeSessionIsAuthoritative: true,
	collect: collectYoutubeBrowser,
	isTombstone: (_stream: string, data: Record<string, unknown>) =>
		data[REMOVED] === true,
} satisfies Parameters<typeof runConnector>[0];

if (isMainModule(import.meta.url)) {
	runConnector(youtubeConnectorConfig);
}
