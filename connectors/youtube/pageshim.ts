// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { openVideoMetadataMemory } from "./video-metadata-memory.ts";
import { validateRecord } from "./schemas.ts";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import {
	type BrowserVideo,
	type HistoryVideoPage,
	readVideos,
} from "./browser-dom.ts";
import { type HistoryApiPage, readHistoryApiPage } from "./history-api.ts";
import {
	type collectYoutubeBrowser,
	hasYoutubeSession,
	historyIdentity,
	inEnglish,
	parseCount,
	resolveWatchedDate,
	videoIdentity,
	youtubeRecordId,
} from "./index.ts";
import { enumerationEnded, readListEnd } from "./page-evidence.ts";

/** Each browse request must finish inside the host's 30-second evaluate limit. */
const HISTORY_FETCH_TIMEOUT_MS = 20_000;
/** Desktop's HistoryCursor records the first rows of a complete walk. */
const HISTORY_HEAD_ANCHORS = 3;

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
export async function collectYoutubeHistoryPageShim(
	ctx: Parameters<typeof collectYoutubeBrowser>[0],
): Promise<void> {
	const stream = "watch_history";
	const memory = openVideoMetadataMemory(ctx.state?.[stream], "phone_history");
	if (ctx.requested.get(stream)?.time_range) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream,
			reason: "scope_not_supported",
			message:
				"Watch history provides dates without watch times, so a time_range cannot be applied.",
			recovery_hint: { action: "not_retriable", retryable: false },
		});
		return;
	}
	const incomplete = (code: string) =>
		ctx.emit({
			type: "SKIP_RESULT",
			stream,
			reason: "inventory_not_proven_complete",
			message: `inventory_not_proven_complete: YouTube did not show the end of watch history (${code}); the rows read so far were saved.`,
			recovery_hint: { action: "retry_by_runtime", retryable: true },
		});
	try {
		await ctx.page.goto(
			inEnglish("https://www.youtube.com/feed/history"),
		);
	} catch {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream,
			reason: "inventory_not_proven_complete",
			message:
				"YouTube mobile history could not be opened. No history was read. Reopen YouTube and retry.",
			recovery_hint: { action: "retry_by_runtime", retryable: true },
		});
		return;
	}
	try {
		if (!(await hasYoutubeSession(ctx.page))) {
			await incomplete("session_missing");
			return;
		}
		const end = (await ctx.page.evaluate(readListEnd as never, {
			kind: "history",
			sessionPresent: true,
		})) as unknown as ReturnType<typeof readListEnd>;
		if (end.pageBlocked) {
			await incomplete("page_blocked");
			return;
		}
		const emptyCandidate =
			end.verifiedEmpty &&
			enumerationEnded(end, 0) &&
			(
				(await ctx.page.evaluate(readVideos as never, {
					mode: "history",
					offset: 0,
					limit: 50,
				})) as unknown as HistoryVideoPage
			).totalRows === 0;
		if (emptyCandidate) {
			const finalEnd = (await ctx.page.evaluate(readListEnd as never, {
				kind: "history",
				sessionPresent: await hasYoutubeSession(ctx.page),
			})) as unknown as ReturnType<typeof readListEnd>;
			if (!finalEnd.verifiedEmpty || !enumerationEnded(finalEnd, 0)) {
				await incomplete("empty_not_proven");
				return;
			}
			await ctx.emit({
				type: "STATE",
				stream,
				cursor: {
					...memory.fields(),
					verified_empty_at: new Date().toISOString(),
					evidence: "youtube_page_data_empty",
				},
			});
			return;
		}
		const browserDate = await ctx.page.evaluate(() => {
			const d = new Date();
			return [d.getFullYear(), d.getMonth(), d.getDate()];
		});
		const date = new Date(
			browserDate[0]!,
			browserDate[1]!,
			browserDate[2]!,
			12,
		);
		const walk = await walkHistory(ctx, date, memory);
		connectorDiagnostic("youtube", "history_walk", {
			stop: walk.stop,
			pages: walk.pages,
			rows: walk.rows,
			skipped: walk.skipped,
			failure: walk.failure ?? undefined,
			status: walk.status ?? undefined,
		});
		if (walk.stop !== "source_end") {
			await incomplete(walk.failure ?? walk.stop);
			return;
		}
		await ctx.emit({
			type: "STATE",
			stream,
			cursor: {
				...memory.fields(),
				version: 2,
				scope: stream,
				phase: "head_reconciliation",
				head_anchor_ids: walk.headAnchors,
				// Desktop's rule: a row whose date could not be resolved keeps the
				// next run a full walk.
				complete: walk.unresolvedDates === 0,
				stop_reason: "source-end",
				evidence: "youtube_history_browse_end",
			},
		});
	} catch {
		await incomplete("read_threw");
	}
}

async function walkHistory(
	ctx: Parameters<typeof collectYoutubeBrowser>[0],
	date: Date,
	memory: ReturnType<typeof openVideoMetadataMemory>,
): Promise<{
	stop: HistoryStop;
	failure: string | null;
	status: number | null;
	pages: number;
	rows: number;
	skipped: number;
	unresolvedDates: number;
	headAnchors: string[];
}> {
	const stream = "watch_history";
	const emitted = new Set<string>();
	const requested = new Set<string>();
	const headAnchors: string[] = [];
	let pages = 0;
	let rows = 0;
	let sourcePosition = 0;
	let skipped = 0;
	let unresolvedDates = 0;
	let page = (await ctx.page.evaluate(readHistoryApiPage as never, {
		mode: "bootstrap",
	})) as unknown as HistoryApiPage;
	const result = (stop: HistoryStop, from: HistoryApiPage | null = null) => ({
		stop,
		failure: from?.failure ?? null,
		status: from?.status ?? null,
		pages,
		rows,
		skipped,
		unresolvedDates,
		headAnchors,
	});
	for (;;) {
		pages += 1;
		if (!page.ok) return result("page_unreadable", page);
		if (!page.signedIn) return result("signed_out_response", page);
		if (!page.evidence?.recognized)
			return result("unrecognized_response", page);
		skipped += page.skippedItems;
		// Only the rows before the first video entry that failed to parse are
		// verified. A row after that gap, or on a later page, may be an older
		// watch of the very video the unread entry holds, and its record would
		// carry the older date.
		const rowPositions =
			page.rowPositions ?? page.rows.map((_, index) => index);
		const parsedPositions = new Set(rowPositions);
		let firstGap = page.videoItems;
		for (let item = 0; item < page.videoItems; item += 1) {
			if (!parsedPositions.has(item)) {
				firstGap = item;
				break;
			}
		}
		for (const [index, video] of page.rows.entries()) {
			const itemPosition = rowPositions[index] ?? index;
			if (itemPosition >= firstGap) break;
			const identity = historyIdentity(video, date);
			if (headAnchors.length < HISTORY_HEAD_ANCHORS) headAnchors.push(identity);
			await emitHistoryRow(
				ctx,
				stream,
				video,
				sourcePosition + itemPosition,
				date,
				emitted,
				memory,
				() => {
					unresolvedDates += 1;
				},
			);
			rows += 1;
		}
		if (firstGap < page.videoItems) return result("rows_unparsed", page);
		sourcePosition += page.videoItems;
		if (!page.evidence.hasContinuation) return result("source_end", page);
		const token = page.evidence.nextContinuation;
		if (!token) return result("continuation_without_token");
		if (requested.has(token)) return result("repeated_continuation");
		requested.add(token);
		await ctx.progress(`YouTube: ${rows} watch history items read`, {
			stream,
			count: rows,
		});
		page = (await ctx.page.evaluate(readHistoryApiPage as never, {
			mode: "continue",
			token,
			timeoutMs: HISTORY_FETCH_TIMEOUT_MS,
		})) as unknown as HistoryApiPage;
	}
}

async function emitHistoryRow(
	ctx: Parameters<typeof collectYoutubeBrowser>[0],
	stream: string,
	video: BrowserVideo,
	position: number,
	date: Date,
	emitted: Set<string>,
	memory: ReturnType<typeof openVideoMetadataMemory>,
	unresolved: () => void,
): Promise<void> {
	// One record per video, its most recent watch first, as before.
	const identity = videoIdentity(video);
	if (emitted.has(identity)) return;
	emitted.add(identity);
	const watchedDate = resolveWatchedDate(
		video.watched_date_label ?? null,
		date,
		video.watched_date_locale,
	);
	if (!watchedDate) unresolved();
	const id = await youtubeRecordId("history|" + identity);
	if (memory.hold(id, video, identity)) return;
	const record = {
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
	await ctx.emitRecord(stream, record);
	if (validateRecord(stream, record).ok && ctx.isRecordSelected?.(stream, record) !== false)
		memory.delivered(id, video);
}
