// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	collectYoutubeBrowser,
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

<<<<<<< HEAD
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
			// The facade only returns dispose, not the waited-for value. Read the
			// value once, right after the wait succeeds, and hand that back, so a
			// caller never sees a value read long after the condition held. If
			// that one read fails, a later jsonValue() reads again.
			let captured: { value: unknown } | undefined;
			try {
				captured = { value: await facade.evaluate(fn, arg) };
			} catch {
				captured = undefined;
			}
			return {
				dispose: () => handle.dispose(),
				jsonValue: async () => (captured ? captured.value : facade.evaluate(fn, arg)),
			};
		},
	} as unknown as Page;
}
=======
/** Each browse request must finish inside the host's 30-second evaluate limit. */
const HISTORY_FETCH_TIMEOUT_MS = 20_000;
/** Desktop's HistoryCursor records the first rows of a complete walk. */
const HISTORY_HEAD_ANCHORS = 3;
>>>>>>> origin/main

type HistoryStop =
	| "source_end"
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
 * (YouTube's own "no next page"), on every run. Rows a complete walk started
 * with are not a stop: a row's identity is its video and watch date, which a
 * deleted and rewatched video can share. Anything else saves the rows read and
 * reports inventory_not_proven_complete with no STATE.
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
	} catch {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream,
			reason: "inventory_not_proven_complete",
			message: "YouTube mobile history could not be opened. No history was read. Reopen YouTube and retry.",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
		});
		return;
	}
	try {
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
<<<<<<< HEAD
		const seen = new Set<string>();
		for (const [position, video] of batch.rows.entries()) {
			if (!video) continue;
			const identity = videoIdentity(video);
			if (seen.has(identity)) continue;
			seen.add(identity);
			await ctx.emitRecord(stream, {
				id: await youtubeRecordId("history|" + identity), position,
				watched_date: resolveWatchedDate(video.watched_date_label ?? null, date),
				watched_date_label: video.watched_date_label ?? null,
				video_id: video.video_id, video_url: video.video_url, video_title: video.video_title,
				channel_title: video.channel_title, channel_url: video.channel_url,
				view_count: parseCount(video.views_text), views_text: video.views_text ?? null,
				description: video.description,
			});
		}
		await incomplete();
	} catch { await incomplete(); }
=======
		const walk = await walkHistory(ctx, date);
		connectorDiagnostic("youtube", "history_walk", {
			stop: walk.stop, pages: walk.pages, rows: walk.rows, skipped: walk.skipped,
			failure: walk.failure ?? undefined, status: walk.status ?? undefined,
		});
		if (walk.stop !== "source_end") { await incomplete(walk.failure ?? walk.stop); return; }
		await ctx.emit({ type: "STATE", stream, cursor: {
			version: 2, scope: stream, phase: "head_reconciliation",
			head_anchor_ids: walk.headAnchors,
			// Desktop's rule: a row whose date could not be resolved keeps the
			// next run a full walk.
			complete: walk.unresolvedDates === 0,
			stop_reason: "source-end",
			evidence: "youtube_history_browse_end",
		} });
	} catch { await incomplete("read_threw"); }
}

async function walkHistory(
	ctx: Parameters<typeof collectYoutubeBrowser>[0],
	date: Date,
): Promise<{
	stop: HistoryStop; failure: string | null; status: number | null; pages: number; rows: number;
	skipped: number; unresolvedDates: number; headAnchors: string[];
}> {
	const stream = "watch_history";
	const emitted = new Set<string>();
	const requested = new Set<string>();
	const headAnchors: string[] = [];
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
>>>>>>> origin/main
}
