// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Pure parsers for the YouTube Takeout connector. Kept free of runtime I/O
 * orchestration (file-existence checks and the emit loop live in index.ts)
 * so they can be unit-tested in isolation.
 *
 * COVERAGE STATUS (verified against a real Takeout only for watch_history):
 *
 *   - watch_history: VERIFIED. Delegates to the shared
 *     src/youtube-watch-history.ts module, whose file path and shape were
 *     confirmed from connectors/google_takeout (existing fixtures/tests).
 *   - profile, subscriptions, playlists, playlist_items, likes, watch_later:
 *     no owner export has been imported yet. Paths and column names come from
 *     public Takeout importers that agree with each other (for example
 *     chronicle-app/chronicle, getBoolean/youtube_takeout_manager,
 *     looechao/YoutubeAutoSubscribe) and a published field list of a real
 *     export (rajm012/YT-WrapUp). Letter case differs between exports, so
 *     columns are found without regard to case. A field with no column stays
 *     null, and a row without its id is reported by the caller.
 */

import { createHash } from "node:crypto";
import {
	buildWatchHistoryRecord as sharedBuildWatchHistoryRecord,
	type WatchHistoryEntry,
} from "../../packages/polyfill-connectors/src/youtube-watch-history.ts";
import type {
	LikeRecord,
	PlaylistItemRecord,
	PlaylistRecord,
	ProfileRecord,
	SubscriptionRecord,
	WatchHistoryRecord,
	WatchLaterRecord,
} from "./types.ts";

const RECORD_ID_HASH_LENGTH = 24;

export function hashId(s: string): string {
	return createHash("sha256")
		.update(s)
		.digest("hex")
		.slice(0, RECORD_ID_HASH_LENGTH);
}

// ── Watch history (shared with google_takeout.youtube_watch_history) ──────

export function buildWatchHistoryRecordFromEntry(
	e: WatchHistoryEntry,
): WatchHistoryRecord | null {
	const shared = sharedBuildWatchHistoryRecord(e);
	if (!shared) {
		return null;
	}
	return {
		id: shared.id,
		watched_at: shared.watched_at,
		video_id: extractVideoId(shared.video_url),
		video_url: shared.video_url,
		video_title: shared.video_title,
		channel_title: shared.channel_name,
		channel_url: shared.channel_url,
		view_count: null,
		description: null,
	};
}

// ── Small shared helpers ───────────────────────────────────────────────────

const VIDEO_ID_QUERY_RE = /[?&]v=([\w-]{6,})/;
const VIDEO_ID_SHORTS_RE = /\/shorts\/([\w-]{6,})/;

export function extractVideoId(url: string | null): string | null {
	if (!url) {
		return null;
	}
	const m = VIDEO_ID_QUERY_RE.exec(url) ?? VIDEO_ID_SHORTS_RE.exec(url);
	return m?.[1] ?? null;
}

export function trimmedOrNull(value: string | undefined | null): string | null {
	const trimmed = value?.trim() ?? "";
	return trimmed === "" ? null : trimmed;
}

export function intOrNull(value: string | undefined | null): number | null {
	const trimmed = value?.trim() ?? "";
	if (trimmed === "") {
		return null;
	}
	const n = Number.parseInt(trimmed, 10);
	return Number.isFinite(n) ? n : null;
}

/**
 * "MM:SS" or "H:MM:SS" duration text to whole seconds. Google's own
 * documented CSV export for playlist items formats duration this way, not
 * as a raw seconds column. Returns null on anything that doesn't parse —
 * never a guess.
 */
export function durationTextToSeconds(
	value: string | undefined | null,
): number | null {
	const trimmed = value?.trim() ?? "";
	if (trimmed === "") {
		return null;
	}
	const parts = trimmed.split(":");
	if (
		parts.length < 2 ||
		parts.length > 3 ||
		!parts.every((p) => /^\d+$/.test(p))
	) {
		return null;
	}
	const nums = parts.map((p) => Number.parseInt(p, 10));
	if (
		nums.some((n) => !Number.isSafeInteger(n)) ||
		nums.slice(1).some((n) => n >= 60)
	) {
		return null;
	}
	let seconds = 0;
	for (const n of nums) {
		seconds = seconds * 60 + n;
	}
	return Number.isSafeInteger(seconds) ? seconds : null;
}

// ── Minimal RFC 4180 CSV row reader ─────────────────────────────────────────
// Not shared with connectors/strava/parsers.ts (a connector never imports
// another connector, and Strava's export has no repeated-header trap this
// reader needs to guard against) — a small self-contained reader instead.

export function parseCsvRows(text: string): string[][] {
	const rows: string[][] = [];
	let row: string[] = [];
	let field = "";
	let inQuotes = false;
	let sawAnyChar = false;

	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (!sawAnyChar && ch === "﻿") {
			continue;
		}
		sawAnyChar = true;

		if (inQuotes) {
			if (ch === '"') {
				if (text[i + 1] === '"') {
					field += '"';
					i += 1;
				} else {
					inQuotes = false;
				}
			} else {
				field += ch;
			}
			continue;
		}

		if (ch === '"') {
			inQuotes = true;
		} else if (ch === ",") {
			row.push(field);
			field = "";
		} else if (ch === "\n") {
			row.push(field);
			rows.push(row);
			row = [];
			field = "";
		} else if (ch !== "\r") {
			field += ch;
		}
	}
	if (field !== "" || row.length > 0) {
		row.push(field);
		rows.push(row);
	}
	return rows;
}

export function headerIndex(header: readonly string[]): Map<string, number> {
	const map = new Map<string, number>();
	header.forEach((name, index) => {
		map.set(name.trim().toLowerCase(), index);
	});
	return map;
}

/** A CSV file's columns by name, and its rows without the blank lines Takeout adds. */
export function parseCsvTable(text: string): {
	columns: Map<string, number>;
	rows: string[][];
} {
	const [header = [], ...body] = parseCsvRows(text);
	return {
		columns: headerIndex(header),
		rows: body.filter((row) => row.length > 1 || row[0]?.trim() !== ""),
	};
}

function cell(
	row: readonly string[],
	columns: ReadonlyMap<string, number>,
	name: string,
): string | undefined {
	const index = columns.get(name.toLowerCase());
	return index === undefined ? undefined : row[index];
}

// ── profile (channels/channel.csv) ─────────────────────────────────────────

/**
 * One row per channel of the account: "Channel ID", "Channel title
 * (original)", "Channel visibility". Handle and statistics are not in the
 * file and stay null.
 */
export function buildProfileRecordFromChannelCsvRow(
	row: readonly string[],
	columns: ReadonlyMap<string, number>,
	email: string | null,
): ProfileRecord | null {
	const id = trimmedOrNull(cell(row, columns, "Channel Id"));
	if (!id) {
		return null;
	}
	return {
		id,
		channel_url: trimmedOrNull(cell(row, columns, "Channel Url")),
		title: trimmedOrNull(cell(row, columns, "Channel Title (Original)")),
		handle: null,
		email,
		joined_at: null,
		avatar_url: null,
		description: null,
		country: null,
		subscriber_count: null,
		view_count: null,
		video_count: null,
	};
}

// ── subscriptions (subscriptions/subscriptions.csv) ─────────────────────────

/**
 * Columns "Channel ID", "Channel URL", "Channel title". Verification,
 * notifications and subscriber count are not in the file and stay null.
 */
export function buildSubscriptionRecordFromCsvRow(
	row: readonly string[],
	columns: ReadonlyMap<string, number>,
): SubscriptionRecord | null {
	const channelId = trimmedOrNull(cell(row, columns, "Channel Id"));
	if (!channelId) {
		return null;
	}
	return {
		id: channelId,
		channel_id: channelId,
		channel_url: trimmedOrNull(cell(row, columns, "Channel Url")),
		channel_title: trimmedOrNull(cell(row, columns, "Channel Title")),
		handle: null,
		avatar_url: null,
		subscriber_count: null,
		description: null,
		is_verified: null,
		notifications: null,
	};
}

export function parseSubscriptionsCsv(text: string): SubscriptionRecord[] {
	const { columns, rows } = parseCsvTable(text);
	return rows.flatMap(
		(row) => buildSubscriptionRecordFromCsvRow(row, columns) ?? [],
	);
}

// ── playlists (playlists/playlists.csv) ─────────────────────────────────────

/**
 * The list of playlists: "Playlist ID", "Playlist title (original)",
 * "Playlist visibility" among others. The videos are in one file per playlist
 * beside it. Owner, video count and view count are not in the file and stay
 * null.
 */
export function buildPlaylistRecordFromCsvRow(
	row: readonly string[],
	columns: ReadonlyMap<string, number>,
): PlaylistRecord | null {
	const id = trimmedOrNull(cell(row, columns, "Playlist Id"));
	if (!id) {
		return null;
	}
	return {
		id,
		title: trimmedOrNull(cell(row, columns, "Playlist Title (Original)")),
		url: null,
		owner: null,
		owner_url: null,
		visibility: trimmedOrNull(cell(row, columns, "Playlist Visibility")),
		video_count: null,
		view_count: null,
	};
}

export function parsePlaylistsCsv(text: string): PlaylistRecord[] {
	const { columns, rows } = parseCsvTable(text);
	return rows.flatMap(
		(row) => buildPlaylistRecordFromCsvRow(row, columns) ?? [],
	);
}

// ── playlist items (playlists/<title>-videos.csv) ───────────────────────────

/**
 * `<title>-videos.csv` or `<title> videos.csv` (exports have either form), and
 * `<title>-videos(1).csv` for a second playlist with the same title.
 */
const PLAYLIST_FILE_RE = /^(.*)[-\s]videos(\(\d+\))?\.csv$/iu;

/** The playlist title in a per-playlist file's name, or null for any other file. */
export function playlistFileTitle(
	fileName: string,
): { numbered: boolean; title: string } | null {
	const match = PLAYLIST_FILE_RE.exec(fileName);
	return match
		? { numbered: match[2] !== undefined, title: match[1] ?? "" }
		: null;
}

/**
 * The id of the playlist a per-playlist file belongs to. The file holds no
 * id, only the title in its name, where Takeout replaces characters a file
 * name can't hold ("CS 194/294" becomes "CS 194_294"). Null when no playlist
 * has the title or more than one does.
 */
export function playlistIdForFile(
	fileName: string,
	playlists: readonly PlaylistRecord[],
): string | null {
	const file = playlistFileTitle(fileName);
	if (!file || file.numbered) {
		return null;
	}
	const exact = (title: string) => title.normalize("NFC");
	const plain = (title: string) =>
		exact(title)
			.toLowerCase()
			.replace(/[^\p{L}\p{M}\p{N}]/gu, "");
	for (const form of [exact, plain]) {
		const wanted = form(file.title);
		const found = playlists.filter(({ title }) => form(title ?? "") === wanted);
		if (wanted !== "" && found.length > 0) {
			return found.length === 1 ? (found[0]?.id ?? null) : null;
		}
	}
	return null;
}

/**
 * Columns "Video ID" and "Playlist video creation timestamp". Title, channel,
 * duration and thumbnail are not in the file and stay null.
 */
export function buildPlaylistItemRecordFromCsvRow(
	row: readonly string[],
	columns: ReadonlyMap<string, number>,
	playlistId: string,
): PlaylistItemRecord | null {
	const videoId = trimmedOrNull(cell(row, columns, "Video Id"));
	if (!videoId) {
		return null;
	}
	return {
		id: hashId(`playlist_item|${playlistId}|${videoId}`),
		playlist_id: playlistId,
		video_id: videoId,
		video_url: `https://www.youtube.com/watch?v=${videoId}`,
		video_title: null,
		channel_title: null,
		channel_url: null,
		duration_seconds: null,
		thumbnail_url: null,
	};
}

export function parsePlaylistItemsCsv(
	text: string,
	playlistId: string,
): PlaylistItemRecord[] {
	const { columns, rows } = parseCsvTable(text);
	return rows.flatMap(
		(row) => buildPlaylistItemRecordFromCsvRow(row, columns, playlistId) ?? [],
	);
}

// ── likes / watch later (playlist-shaped, share the item CSV shape) ────────

/**
 * "Liked videos" and "Watch later" are playlists in YouTube's own model, with
 * a file of the same shape, mapped to the likes and watch_later records.
 */
export function buildLikeRecordFromCsvRow(
	row: readonly string[],
	columns: ReadonlyMap<string, number>,
): LikeRecord | null {
	const videoId = trimmedOrNull(cell(row, columns, "Video Id"));
	if (!videoId) {
		return null;
	}
	return {
		id: hashId(`like|${videoId}`),
		video_id: videoId,
		video_url: `https://www.youtube.com/watch?v=${videoId}`,
		video_title: null,
		channel_title: null,
		channel_url: null,
		duration_seconds: null,
		thumbnail_url: null,
	};
}

export function parseLikesCsv(text: string): LikeRecord[] {
	const { columns, rows } = parseCsvTable(text);
	return rows.flatMap((row) => buildLikeRecordFromCsvRow(row, columns) ?? []);
}

export function buildWatchLaterRecordFromCsvRow(
	row: readonly string[],
	columns: ReadonlyMap<string, number>,
): WatchLaterRecord | null {
	const videoId = trimmedOrNull(cell(row, columns, "Video Id"));
	if (!videoId) {
		return null;
	}
	return {
		id: hashId(`watch_later|${videoId}`),
		video_id: videoId,
		video_url: `https://www.youtube.com/watch?v=${videoId}`,
		video_title: null,
		channel_title: null,
		channel_url: null,
		duration_seconds: null,
		thumbnail_url: null,
	};
}

export function parseWatchLaterCsv(text: string): WatchLaterRecord[] {
	const { columns, rows } = parseCsvTable(text);
	return rows.flatMap(
		(row) => buildWatchLaterRecordFromCsvRow(row, columns) ?? [],
	);
}
