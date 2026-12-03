// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { BrowserCollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";

// Connector-local adapters use only the documented PageShim facade. They do
// not probe absent members (which the mobile harness records as stub hits).
type Page = BrowserCollectContext["page"];
export function youtubePageShimAdapter(facade: Pick<Page, "goto" | "evaluate" | "waitForFunction">): Page {
	return {
		goto: (url: string, options?: unknown) => facade.goto(url, options as never),
		evaluate: facade.evaluate.bind(facade),
		waitForTimeout: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
		locator: (selector: string) => ({
			count: () => facade.evaluate((value) => document.querySelectorAll(value).length, selector),
			first: () => ({
				click: () => facade.evaluate((value) => {
					const element = document.querySelector<HTMLElement>(value);
					if (!element) throw new Error("youtube_click_target_missing");
					element.click();
				}, selector),
			}),
		}),
		waitForFunction: async (fn: Parameters<Page["evaluate"]>[0], arg: unknown, options?: { timeout?: number }) => {
			const handle = await facade.waitForFunction(fn as never, arg, options);
			// The facade only returns dispose; reread rather than claiming the
			// unsupported JSHandle.jsonValue capability.
			return { dispose: () => handle.dispose(), jsonValue: () => facade.evaluate(fn, arg) };
		},
	} as unknown as Page;
}

import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	collectYoutubeBrowser,
	type HistoryCursor,
	hasYoutubeSession,
	historyIdentity,
	parseCount,
	resolveWatchedDate,
	videoIdentity,
	youtubeRecordId,
} from "./index.ts";
import { type BrowserVideo, type HistoryVideoPage, readVideos } from "./browser-dom.ts";
import { type HistoryApiPage, readHistoryApiPage } from "./history-api.ts";
import { enumerationEnded, readListEnd } from "./page-evidence.ts";

/** Each browse request must finish inside the host's 30-second evaluate limit. */
const HISTORY_FETCH_TIMEOUT_MS = 20_000;
/** Rows a complete walk remembers so the next incremental run can stop at them. */
const HISTORY_HEAD_ANCHORS = 3;

type HistoryStop =
	| "source_end"
	| "known_head"
	| "page_unreadable"
	| "signed_out_response"
	| "unrecognized_response"
	| "rows_unparsed"
	| "repeated_continuation"
	| "continuation_without_token";

/**
 * Mobile watch history walks YouTube's own browse pages: the page-load data,
 * then one in-page browse request per continuation token. The list is
 * complete only when a recognized, signed-in response has no continuation
 * (YouTube's own "no next page"), or, on an incremental run after a complete
 * one, when the walk reaches the rows the last complete walk started with.
 * Anything else saves the rows read and reports inventory_not_proven_complete
 * with no STATE.
 */
export async function collectYoutubeHistoryPageShim(ctx: Parameters<typeof collectYoutubeBrowser>[0]): Promise<void> {
	const stream = "watch_history";
	if (ctx.requested.get(stream)?.time_range) {
		await ctx.emit({ type: "SKIP_RESULT", stream, reason: "scope_not_supported",
			message: "Watch history provides dates without watch times, so a time_range cannot be applied.",
			recovery_hint: { action: "not_retriable", retryable: false } });
		return;
	}
	const incomplete = (code: string) => ctx.emit({ type: "SKIP_RESULT", stream,
		reason: "inventory_not_proven_complete",
		message: `inventory_not_proven_complete: YouTube did not show the end of watch history (${code}); the rows read so far were saved.`,
		recovery_hint: { action: "retry_by_runtime", retryable: true } });
	try {
		await ctx.page.goto("https://www.youtube.com/feed/history");
		if (!(await hasYoutubeSession(ctx.page))) { await incomplete("session_missing"); return; }
		const end = await ctx.page.evaluate(readListEnd as never, { kind: "history", sessionPresent: true }) as unknown as ReturnType<typeof readListEnd>;
		if (end.pageBlocked) { await incomplete("page_blocked"); return; }
		const emptyCandidate = end.verifiedEmpty && enumerationEnded(end, 0)
			&& (await ctx.page.evaluate(readVideos as never, { mode: "history", offset: 0, limit: 50 }) as unknown as HistoryVideoPage).totalRows === 0;
		if (emptyCandidate) {
			const finalEnd = await ctx.page.evaluate(readListEnd as never, {
				kind: "history", sessionPresent: await hasYoutubeSession(ctx.page),
			}) as unknown as ReturnType<typeof readListEnd>;
			if (!finalEnd.verifiedEmpty || !enumerationEnded(finalEnd, 0)) { await incomplete("empty_not_proven"); return; }
			await ctx.emit({ type: "STATE", stream, cursor: { verified_empty_at: new Date().toISOString(), evidence: "youtube_page_data_empty" } });
			return;
		}
		const browserDate = await ctx.page.evaluate(() => { const d = new Date(); return [d.getFullYear(), d.getMonth(), d.getDate()]; });
		const date = new Date(browserDate[0]!, browserDate[1]!, browserDate[2]!, 12);
		const prior = ctx.collectionMode === "full_refresh" ? undefined : ctx.state?.[stream] as HistoryCursor | undefined;
		const knownHead = prior?.complete === true && prior.head_anchor_ids?.length ? prior.head_anchor_ids : null;
		const walk = await walkHistory(ctx, date, knownHead);
		connectorDiagnostic("youtube", "history_walk", {
			stop: walk.stop, pages: walk.pages, rows: walk.rows, skipped: walk.skipped,
			failure: walk.failure ?? undefined, status: walk.status ?? undefined,
		});
		if (walk.stop !== "source_end" && walk.stop !== "known_head") { await incomplete(walk.failure ?? walk.stop); return; }
		await ctx.emit({ type: "STATE", stream, cursor: {
			version: 2, scope: stream, phase: "head_reconciliation",
			head_anchor_ids: walk.headAnchors.length > 0 ? walk.headAnchors : (prior?.head_anchor_ids ?? []),
			// Desktop's rule: a row whose date could not be resolved keeps the
			// next run a full walk.
			complete: walk.unresolvedDates === 0,
			stop_reason: walk.stop === "known_head" ? "head-reconciled" : "source-end",
			evidence: walk.stop === "known_head" ? "youtube_history_known_head" : "youtube_history_browse_end",
		} });
	} catch { await incomplete("read_threw"); }
}

async function walkHistory(
	ctx: Parameters<typeof collectYoutubeBrowser>[0],
	date: Date,
	knownHead: readonly string[] | null,
): Promise<{
	stop: HistoryStop; failure: string | null; status: number | null; pages: number; rows: number;
	skipped: number; unresolvedDates: number; headAnchors: string[];
}> {
	const stream = "watch_history";
	const emitted = new Set<string>();
	const requested = new Set<string>();
	const headAnchors: string[] = [];
	let matched = 0;
	let pages = 0;
	let rows = 0;
	let skipped = 0;
	let unresolvedDates = 0;
	let page = await ctx.page.evaluate(readHistoryApiPage as never, { mode: "bootstrap" }) as unknown as HistoryApiPage;
	const result = (stop: HistoryStop, from: HistoryApiPage | null = null) => ({
		stop, failure: from?.failure ?? null, status: from?.status ?? null, pages, rows, skipped, unresolvedDates, headAnchors,
	});
	for (;;) {
		pages += 1;
		if (!page.ok) return result("page_unreadable", page);
		if (!page.signedIn) return result("signed_out_response", page);
		if (!page.evidence?.recognized) return result("unrecognized_response", page);
		skipped += page.skippedItems;
		for (const video of page.rows) {
			const identity = historyIdentity(video, date);
			if (headAnchors.length < HISTORY_HEAD_ANCHORS) headAnchors.push(identity);
			if (knownHead) {
				matched = identity === knownHead[matched] ? matched + 1 : identity === knownHead[0] ? 1 : 0;
				if (matched === knownHead.length) return result("known_head");
			}
			await emitHistoryRow(ctx, stream, video, rows, date, emitted, () => { unresolvedDates += 1; });
			rows += 1;
		}
		// Every video entry on the page must have parsed, or rows are missing.
		if (page.rows.length !== page.videoItems) return result("rows_unparsed", page);
		if (!page.evidence.hasContinuation) return result("source_end");
		const token = page.evidence.nextContinuation;
		if (!token) return result("continuation_without_token");
		if (requested.has(token)) return result("repeated_continuation");
		requested.add(token);
		await ctx.progress(`YouTube: ${rows} watch history items read`, { stream, count: rows });
		page = await ctx.page.evaluate(readHistoryApiPage as never, {
			mode: "continue", token, timeoutMs: HISTORY_FETCH_TIMEOUT_MS,
		}) as unknown as HistoryApiPage;
	}
}

async function emitHistoryRow(
	ctx: Parameters<typeof collectYoutubeBrowser>[0],
	stream: string,
	video: BrowserVideo,
	position: number,
	date: Date,
	emitted: Set<string>,
	unresolved: () => void,
): Promise<void> {
	// One record per video, its most recent watch first, as before.
	const identity = videoIdentity(video);
	if (emitted.has(identity)) return;
	emitted.add(identity);
	const watchedDate = resolveWatchedDate(video.watched_date_label ?? null, date);
	if (!watchedDate) unresolved();
	await ctx.emitRecord(stream, {
		id: await youtubeRecordId("history|" + identity), position,
		watched_date: watchedDate,
		watched_date_label: video.watched_date_label ?? null,
		video_id: video.video_id, video_url: video.video_url, video_title: video.video_title,
		channel_title: video.channel_title, channel_url: video.channel_url,
		view_count: parseCount(video.views_text), views_text: video.views_text ?? null,
		description: video.description,
	});
}
