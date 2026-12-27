// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One page of watch history read from YouTube's own browse data, in the page.
 *
 * The mobile host cannot observe the page's own network responses, so the
 * history walk makes the browse request itself: an in-page, same-origin
 * `fetch` of `/youtubei/v1/browse` with the continuation token, the page's own
 * client context (`ytcfg`) and the signed-in authorization header the page
 * itself sends. The first page is the page-load data (`ytInitialData`).
 *
 * Rows and end evidence come from the same response, so every row is
 * accounted for: parsed rows retain their source positions, and a page with
 * an unreadable video cannot prove complete history. The continuation facts come from the shared
 * `HISTORY_RESPONSE_EVIDENCE_SOURCE` parser that Desktop uses.
 *
 * Like page-evidence.ts, the page code is one string, so the function sent to
 * the page has no bundler helpers in it and tests run the same code.
 */

import type { BrowserVideo } from "./browser-dom.ts";
import {
	HISTORY_RESPONSE_EVIDENCE_SOURCE,
	type HistoryResponseEvidence,
} from "./page-evidence.ts";

export type HistoryApiRequest =
	| { readonly mode: "bootstrap" }
	| {
			readonly mode: "continue";
			readonly token: string;
			/** Below the host's 30-second evaluate limit. */
			readonly timeoutMs: number;
	  };

/** Why a history page could not be read. */
export type HistoryApiFailure =
	| "no_page_data"
	| "no_client_config"
	| "no_sign_in_cookie"
	| "http_status"
	| "not_json"
	| "timeout"
	| "fetch_threw";

export interface HistoryApiPage {
	readonly ok: boolean;
	readonly failure: HistoryApiFailure | null;
	readonly status: number | null;
	/** `responseContext.mainAppWebResponseContext.loggedOut === false`. */
	readonly signedIn: boolean;
	readonly evidence: HistoryResponseEvidence | null;
	/** Parsed videos in page order, each with its section's date label. */
	readonly rows: readonly BrowserVideo[];
	/** Zero-based source video positions, excluding non-video entries. */
	readonly rowPositions: readonly number[];
	/** Video entries found in the page's item sections. */
	readonly videoItems: number;
	/** Entries that are not single videos (Shorts shelves, messages). */
	readonly skippedItems: number;
}

const HISTORY_API_FUNCTION = String.raw`async (request) => {
	const readEvidence = ${HISTORY_RESPONSE_EVIDENCE_SOURCE};
	const BASE = "https://www.youtube.com";
	const asObject = (node) =>
		typeof node === "object" && node !== null && !Array.isArray(node) ? node : null;
	const textOf = (value) => {
		const object = asObject(value);
		if (typeof value === "string") return value.trim() || null;
		if (!object) return null;
		if (typeof object.simpleText === "string") return object.simpleText.trim() || null;
		if (typeof object.content === "string") return object.content.trim() || null;
		if (Array.isArray(object.runs))
			return object.runs.map((run) => (typeof run?.text === "string" ? run.text : "")).join("").trim() || null;
		return null;
	};
	const absolute = (path) => {
		if (typeof path !== "string" || path.length === 0) return null;
		try {
			const url = new URL(path, BASE);
			return url.origin === BASE ? url.href : null;
		} catch {
			return null;
		}
	};
	const browseUrl = (run) => {
		const endpoint = asObject(run?.navigationEndpoint)?.browseEndpoint ??
			asObject(asObject(asObject(run?.onTap)?.innertubeCommand)?.browseEndpoint);
		const base = asObject(endpoint)?.canonicalBaseUrl;
		if (typeof base === "string") return absolute(base);
		const id = asObject(endpoint)?.browseId;
		return typeof id === "string" && id.startsWith("UC") ? BASE + "/channel/" + id : null;
	};
	const config = window.ytcfg;
	const get = (key) => typeof config?.get === "function" ? config.get(key) : asObject(config?.data_)?.[key];
	// Day headings ("Heute", "25. Dez.") are in the language of the page.
	const language = asObject(asObject(get("INNERTUBE_CONTEXT"))?.client)?.hl ?? document.documentElement?.lang;
	const VIDEO_ID = /^[\w-]{11}$/;
	const video = (id, fields) => ({
		video_id: id,
		video_url: BASE + "/watch?v=" + id,
		video_title: fields.title ?? null,
		channel_title: fields.channelTitle ?? null,
		channel_url: fields.channelUrl ?? null,
		duration_text: fields.duration ?? null,
		...(fields.unavailable === true ? { unavailable: true } : {}),
		thumbnail_url: typeof fields.thumbnail === "string" && /^https?:\/\//i.test(fields.thumbnail) ? fields.thumbnail : null,
		watched_date_label: fields.label ?? null,
		...(typeof language === "string" && language ? { watched_date_locale: language } : {}),
		views_text: fields.views ?? null,
		description: fields.description ?? null,
	});
	const findBadge = (node, depth = 0) => {
		if (depth > 12) return null;
		if (Array.isArray(node)) {
			for (const child of node) {
				const found = findBadge(child, depth + 1);
				if (found) return found;
			}
			return null;
		}
		const object = asObject(node);
		if (!object) return null;
		const badge = asObject(object.thumbnailBadgeViewModel);
		if (badge && typeof badge.text === "string" && /^\d+(?::\d+)+$/.test(badge.text.trim())) return badge.text.trim();
		for (const child of Object.values(object)) {
			const found = findBadge(child, depth + 1);
			if (found) return found;
		}
		return null;
	};
	const lastThumbnail = (thumbnail) => {
		const list = asObject(thumbnail)?.thumbnails;
		return Array.isArray(list) && list.length > 0 ? list[list.length - 1]?.url : null;
	};
	// Each parser returns a video, "skip" for an entry that is not a single
	// video, or null when a video entry did not parse.
	const parsers = {
		lockupViewModel: (entry, label) => {
			const type = String(entry.contentType ?? "");
			if (type && type !== "LOCKUP_CONTENT_TYPE_VIDEO") return "skip";
			const id = entry.contentId;
			if (typeof id !== "string" || !VIDEO_ID.test(id)) return null;
			const meta = asObject(asObject(entry.metadata)?.lockupMetadataViewModel);
			const rows = asObject(asObject(meta?.metadata)?.contentMetadataViewModel)?.metadataRows;
			const parts = Array.isArray(rows) ? rows.flatMap((row) => Array.isArray(row?.metadataParts) ? row.metadataParts : []) : [];
			const texts = parts.map((part) => textOf(part?.text)).filter(Boolean);
			const channelPart = parts.find((part) => Array.isArray(part?.text?.commandRuns) && part.text.commandRuns.some((run) => browseUrl(run)));
			const sources = asObject(asObject(asObject(entry.contentImage)?.thumbnailViewModel)?.image)?.sources;
			return video(id, {
				title: textOf(meta?.title),
				channelTitle: textOf(channelPart?.text) ?? texts[0] ?? null,
				channelUrl: channelPart ? channelPart.text.commandRuns.map(browseUrl).find(Boolean) : null,
				duration: findBadge(entry.contentImage),
				thumbnail: Array.isArray(sources) ? sources[0]?.url : null,
				views: [...texts].reverse().find((text) => /view/i.test(text)) ?? null,
				label,
			});
		},
		videoRenderer: (entry, label) => {
			const id = entry.videoId;
			if (typeof id !== "string" || !VIDEO_ID.test(id)) return null;
			const owner = entry.ownerText ?? entry.longBylineText ?? entry.shortBylineText;
			return video(id, {
				title: textOf(entry.title),
				channelTitle: textOf(owner),
				channelUrl: Array.isArray(owner?.runs) ? owner.runs.map(browseUrl).find(Boolean) ?? null : null,
				duration: textOf(entry.lengthText),
				unavailable: entry.isPlayable === false,
				thumbnail: lastThumbnail(entry.thumbnail),
				views: textOf(entry.viewCountText) ?? textOf(entry.shortViewCountText),
				description: textOf(entry.descriptionSnippet),
				label,
			});
		},
		videoWithContextRenderer: (entry, label) => {
			const id = entry.videoId;
			if (typeof id !== "string" || !VIDEO_ID.test(id)) return null;
			const owner = entry.shortBylineText ?? entry.longBylineText;
			return video(id, {
				title: textOf(entry.headline),
				channelTitle: textOf(owner),
				channelUrl: Array.isArray(owner?.runs) ? owner.runs.map(browseUrl).find(Boolean) ?? null : null,
				duration: textOf(entry.lengthText),
				unavailable: entry.isPlayable === false,
				thumbnail: lastThumbnail(entry.thumbnail),
				views: textOf(entry.shortViewCountText),
				label,
			});
		},
	};
	const SKIPPED = new Set(["reelShelfRenderer", "shortsLockupViewModel", "reelItemRenderer", "messageRenderer", "continuationItemRenderer"]);
	const UNSECTIONED_VIDEOS = new Set([
		"videoRenderer", "gridVideoRenderer", "compactVideoRenderer", "videoWithContextRenderer",
		"richItemRenderer", "lockupViewModel", "playlistVideoRenderer", "playlistPanelVideoRenderer",
	]);
	const UNSECTIONED_SKIPPED = new Set(["shortsLockupViewModel", "reelItemRenderer"]);
	const readRows = (root) => {
		const rows = [];
		const rowPositions = [];
		let videoItems = 0;
		let skippedItems = 0;
		let visited = 0;
		const visit = (node) => {
			if (++visited > 20000) return;
			if (Array.isArray(node)) {
				for (const child of node) visit(child);
				return;
			}
			const object = asObject(node);
			if (!object) return;
			const section = asObject(object.itemSectionRenderer);
			if (section) {
				const label = textOf(asObject(asObject(section.header)?.itemSectionHeaderRenderer)?.title);
				for (const item of Array.isArray(section.contents) ? section.contents : []) {
					const [key, entry] = Object.entries(asObject(item) ?? {})[0] ?? [];
					if (key && SKIPPED.has(key)) {
						if (key !== "continuationItemRenderer") skippedItems += 1;
						continue;
					}
					const parse = key ? parsers[key] : undefined;
					const parsed = parse && asObject(entry) ? parse(entry, label) : null;
					if (parsed === "skip") {
						skippedItems += 1;
						continue;
					}
					if (parsed) {
						rows.push(parsed);
						rowPositions.push(videoItems);
					}
					videoItems += 1;
				}
				return;
			}
			// A video entry outside a dated section has no row here. Count it
			// (a wrapper and its video once) so the walk sees an unread entry
			// instead of an empty, finished page.
			for (const [key, child] of Object.entries(object)) {
				const entry = asObject(child);
				if (entry && UNSECTIONED_SKIPPED.has(key)) {
					skippedItems += 1;
				} else if (entry && UNSECTIONED_VIDEOS.has(key)) {
					if (key === "lockupViewModel" && parsers.lockupViewModel(entry, null) === "skip") skippedItems += 1;
					else videoItems += 1;
				} else {
					visit(child);
				}
			}
		};
		visit(root);
		return { rows, rowPositions, videoItems, skippedItems, bounded: visited <= 20000 };
	};
	const failed = (failure, status = null) => ({
		ok: false, failure, status, signedIn: false, evidence: null, rows: [], rowPositions: [], videoItems: 0, skippedItems: 0,
	});
	const page = (data, requestedToken, status) => {
		const read = readRows(data);
		if (!read.bounded) return failed("not_json", status);
		const loggedOut = asObject(asObject(asObject(data)?.responseContext)?.mainAppWebResponseContext)?.loggedOut;
		return {
			ok: true,
			failure: null,
			status,
			signedIn: loggedOut === false,
			// Only the list region carries continuation evidence; headers,
			// topbars and response context do not.
			evidence: readEvidence(
				request.mode === "bootstrap"
					? { contents: asObject(data)?.contents }
					: { onResponseReceivedActions: asObject(data)?.onResponseReceivedActions },
				requestedToken,
				new Set(),
			),
			rows: read.rows,
			rowPositions: read.rowPositions,
			videoItems: read.videoItems,
			skippedItems: read.skippedItems,
		};
	};
	if (request.mode === "bootstrap") {
		const data = window.ytInitialData;
		if (!asObject(data)) return failed("no_page_data");
		return page(data, null, null);
	}
	const context = asObject(get("INNERTUBE_CONTEXT"));
	if (!context) return failed("no_client_config");
	const cookies = new Map(document.cookie.split(/;\s*/).filter(Boolean).map((pair) => {
		const at = pair.indexOf("=");
		return at < 0 ? [pair, ""] : [pair.slice(0, at), pair.slice(at + 1)];
	}));
	const origin = location.origin;
	const seconds = Math.floor(Date.now() / 1000);
	const sha1 = async (secret) => {
		const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(seconds + " " + secret + " " + origin));
		return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
	};
	// The same signed-in header the page's own requests carry.
	const schemes = [
		["SAPISIDHASH", cookies.get("SAPISID") || cookies.get("__Secure-3PAPISID")],
		["SAPISID1PHASH", cookies.get("__Secure-1PAPISID")],
		["SAPISID3PHASH", cookies.get("__Secure-3PAPISID")],
	].filter(([, secret]) => secret);
	if (schemes.length === 0) return failed("no_sign_in_cookie");
	const authorization = (await Promise.all(schemes.map(async ([name, secret]) =>
		name + " " + seconds + "_" + (await sha1(secret))))).join(" ");
	const headers = {
		"content-type": "application/json",
		authorization,
		"x-origin": origin,
		"x-goog-authuser": String(get("SESSION_INDEX") ?? 0),
		"x-youtube-client-name": String(get("INNERTUBE_CONTEXT_CLIENT_NAME") ?? ""),
		"x-youtube-client-version": String(get("INNERTUBE_CLIENT_VERSION") ?? asObject(context.client)?.clientVersion ?? ""),
	};
	const visitor = asObject(context.client)?.visitorData;
	if (typeof visitor === "string") headers["x-goog-visitor-id"] = visitor;
	const delegated = get("DELEGATED_SESSION_ID");
	if (typeof delegated === "string" && delegated) headers["x-goog-pageid"] = delegated;
	const key = get("INNERTUBE_API_KEY");
	const url = origin + "/youtubei/v1/browse?prettyPrint=false" +
		(typeof key === "string" && key ? "&key=" + encodeURIComponent(key) : "");
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), request.timeoutMs);
	try {
		const response = await fetch(url, {
			method: "POST",
			credentials: "include",
			headers,
			body: JSON.stringify({ context, continuation: request.token }),
			signal: controller.signal,
		});
		if (response.status < 200 || response.status >= 300) return failed("http_status", response.status);
		let data;
		try {
			data = await response.json();
		} catch {
			return failed("not_json", response.status);
		}
		return page(data, request.token, response.status);
	} catch (error) {
		return failed(controller.signal.aborted ? "timeout" : "fetch_threw");
	} finally {
		clearTimeout(timer);
	}
}`;

/** Runs in the page. Reads one history page from page data or a browse request. */
export const readHistoryApiPage = Object.defineProperty(
	new Function("request", `return (${HISTORY_API_FUNCTION})(request);`),
	"name",
	{ value: "readHistoryApiPage" },
) as (request: HistoryApiRequest) => Promise<HistoryApiPage>;
