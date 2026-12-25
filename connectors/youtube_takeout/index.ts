#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * PDPP YouTube Connector (v0.1.0) — file-based, manual import.
 *
 * Auth: none. This optional profile imports a Google Takeout "YouTube and
 * YouTube Music" export. The browser-first Vana profile is connectors/youtube.
 *
 * User goes to https://takeout.google.com/, selects "YouTube and YouTube
 * Music", downloads the archive, and places the .zip (or the extracted
 * directory) into YOUTUBE_TAKEOUT_DIR (defaults to
 * ~/.pdpp/imports/youtube/).
 *
 * Streams (see docs/migration/connector-cutover/capability-map.json,
 * source "youtube"):
 *   - profile             channel.csv                       UNVERIFIED path/columns
 *   - subscriptions       subscriptions/subscriptions.csv   UNVERIFIED path/columns
 *   - playlists           playlists/playlists.csv           UNVERIFIED path/columns
 *   - playlist_items      playlists/<name>-videos.csv       UNVERIFIED path/columns
 *   - likes               playlists/Liked videos-videos.csv UNVERIFIED path/columns
 *   - watch_later         playlists/Watch later-videos.csv  UNVERIFIED path/columns
 *   - watch_history       history/watch-history.json        VERIFIED (shared parser,
 *                                                            same file format as
 *                                                            google_takeout.youtube_watch_history)
 *
 * "UNVERIFIED" means: no fixture or repo evidence confirms this file's
 * existence, path, or column names in a real Takeout export. The parsers
 * are written from Google's documented Takeout conventions and are
 * defensive (null the field rather than guess). Each stream
 * declares its static verification state in the manifest.
 *
 * Accepts either a .zip archive (as downloaded from Takeout) or an
 * already-extracted directory in YOUTUBE_TAKEOUT_DIR, following the
 * manual_or_upload pattern of connectors/strava and connectors/google_maps.
 */

import { existsSync, readdirSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import type { CollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnector } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	adsLeftOutMessage,
	type WatchHistoryEntry,
} from "../../packages/polyfill-connectors/src/youtube-watch-history.ts";
import {
	buildPlaylistItemRecordFromCsvRow,
	buildPlaylistRecordFromCsvRow,
	buildProfileRecordFromChannelCsvRow,
	buildSubscriptionRecordFromCsvRow,
	buildWatchHistoryRecordFromEntry,
	hashId,
	parseCsvRows,
	parseLikesCsv,
	parseWatchLaterCsv,
} from "./parsers.ts";
import { validateRecord } from "./schemas.ts";
import type { YoutubeState } from "./types.ts";

const PROFILE_STREAM = "profile";
const SUBSCRIPTIONS_STREAM = "subscriptions";
const PLAYLISTS_STREAM = "playlists";
const PLAYLIST_ITEMS_STREAM = "playlist_items";
const LIKES_STREAM = "likes";
const WATCH_LATER_STREAM = "watch_later";
const WATCH_HISTORY_STREAM = "watch_history";

type CoverageFact = {
	stream: string;
	requested: true;
	source: "takeout";
	expected_file_present?: boolean;
	emitted_count: number;
	enumerated_count?: number;
};

function makeCoverageFacts(ctx: CollectContext): Map<string, CoverageFact> {
	return new Map(
		[
			PROFILE_STREAM,
			SUBSCRIPTIONS_STREAM,
			PLAYLISTS_STREAM,
			PLAYLIST_ITEMS_STREAM,
			LIKES_STREAM,
			WATCH_LATER_STREAM,
			WATCH_HISTORY_STREAM,
		]
			.filter((stream) => ctx.requested.has(stream))
			.map((stream) => [
				stream,
				{
					stream,
					requested: true,
					source: "takeout",
					emitted_count: 0,
				},
			]),
	);
}

async function emitCoverageProgress(
	ctx: CollectContext,
	facts: Iterable<CoverageFact>,
): Promise<void> {
	const sorted = [...facts].sort((a, b) => a.stream.localeCompare(b.stream));
	// One diagnostic line per stream keeps each line well under the helper's
	// length bound. The same facts the old JSON PROGRESS carried.
	for (const fact of sorted) {
		connectorDiagnostic("youtube_takeout", "coverage", { ...fact });
	}
	const saved = sorted.reduce((sum, fact) => sum + fact.emitted_count, 0);
	await ctx.emit({
		type: "PROGRESS",
		message: `Finished YouTube Takeout: ${saved} ${saved === 1 ? "item" : "items"} saved`,
	});
}

/**
 * A Takeout export can be handed over as the downloaded .zip, or already
 * extracted into a directory (the strava/google_maps convention — see
 * findUploadedArtifact in connectors/strava/index.ts). Only the extracted-
 * directory shape is implemented for v0.1.0: Takeout ZIPs are large,
 * multi-file archives, and streaming individual named members out of an
 * arbitrary-depth ZIP (rather than one flat CSV as Strava's archive is)
 * is real additional work this lane has not yet proven against a real
 * export. Until then, a .zip in the import dir is reported through
 * source_unreadable with remediation text telling
 * the owner to extract it — never silently ignored.
 */
function resolveExportRoot(importDir: string): {
	root: string | null;
	sawZipOnly: boolean;
} {
	if (!existsSync(importDir)) {
		return { root: null, sawZipOnly: false };
	}
	let entries: string[] = [];
	try {
		entries = readdirSync(importDir);
	} catch {
		return { root: null, sawZipOnly: false };
	}
	// The extracted export's own top-level folder is literally named this by
	// Takeout; accept either the import dir itself (owner extracted directly
	// into it) or one level of that named subfolder.
	const named = entries.find((name) => name === "YouTube and YouTube Music");
	if (named) {
		return { root: join(importDir, named), sawZipOnly: false };
	}
	const looksExtracted =
		existsSync(join(importDir, "history")) ||
		existsSync(join(importDir, "subscriptions")) ||
		existsSync(join(importDir, "playlists")) ||
		existsSync(join(importDir, "Channel"));
	if (looksExtracted) {
		return { root: importDir, sawZipOnly: false };
	}
	const sawZipOnly = entries.some((name) =>
		name.toLowerCase().endsWith(".zip"),
	);
	return { root: null, sawZipOnly };
}

async function readJsonIf(path: string): Promise<unknown> {
	if (!existsSync(path)) {
		return null;
	}
	try {
		return JSON.parse(await readFile(path, "utf8")) as unknown;
	} catch {
		return null;
	}
}

async function readTextIf(path: string): Promise<string | null> {
	if (!existsSync(path)) {
		return null;
	}
	try {
		return await readFile(path, "utf8");
	} catch {
		return null;
	}
}

async function collectProfile(
	ctx: CollectContext,
	root: string,
	coverage: Map<string, CoverageFact>,
): Promise<void> {
	if (!ctx.requested.has(PROFILE_STREAM)) {
		return;
	}
	const path = join(root, "Channel", "channel.csv");
	const text = await readTextIf(path);
	const fact = coverage.get(PROFILE_STREAM);
	if (fact) fact.expected_file_present = Boolean(text);
	if (!text) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: PROFILE_STREAM,
			reason: "file_not_found_in_export",
			message: `Channel export was not found at the expected path (${path}).`,
		});
		return;
	}
	const rows = parseCsvRows(text);
	const [header, ...body] = rows;
	if (!header || body.length === 0) {
		return;
	}
	const columns = new Map(header.map((name, i) => [name.trim(), i]));
	const record = buildProfileRecordFromChannelCsvRow(
		body[0] ?? [],
		columns,
		null,
	);
	if (!record) {
		return;
	}
	if (fact) fact.enumerated_count = body.length;
	await ctx.emitRecord(PROFILE_STREAM, { ...record });
	if (fact) fact.emitted_count += 1;
}

async function collectSubscriptions(
	ctx: CollectContext,
	root: string,
	coverage: Map<string, CoverageFact>,
): Promise<void> {
	if (!ctx.requested.has(SUBSCRIPTIONS_STREAM)) {
		return;
	}
	const path = join(root, "subscriptions", "subscriptions.csv");
	const text = await readTextIf(path);
	const fact = coverage.get(SUBSCRIPTIONS_STREAM);
	if (fact) fact.expected_file_present = Boolean(text);
	if (!text) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: SUBSCRIPTIONS_STREAM,
			reason: "file_not_found_in_export",
			message: `Subscriptions export was not found at the expected path (${path}).`,
		});
		return;
	}
	const rows = parseCsvRows(text);
	const [header, ...body] = rows;
	if (!header) {
		return;
	}
	if (fact)
		fact.enumerated_count = body.filter(
			(row) => !(row.length === 1 && row[0]?.trim() === ""),
		).length;
	const columns = new Map(header.map((name, i) => [name.trim(), i]));
	for (const row of body) {
		if (row.length === 1 && row[0]?.trim() === "") {
			continue;
		}
		const record = buildSubscriptionRecordFromCsvRow(row, columns);
		if (!record) {
			continue;
		}
		await ctx.emitRecord(SUBSCRIPTIONS_STREAM, { ...record });
		if (fact) fact.emitted_count += 1;
	}
}

interface PlaylistFileEntry {
	name: string;
}

function listPlaylistItemFiles(playlistsDir: string): PlaylistFileEntry[] {
	try {
		return readdirSync(playlistsDir)
			.filter((name) => name.toLowerCase().endsWith("-videos.csv"))
			.map((name) => ({ name }));
	} catch {
		return [];
	}
}

async function collectPlaylists(
	ctx: CollectContext,
	root: string,
	coverage: Map<string, CoverageFact>,
): Promise<void> {
	const wantsPlaylists = ctx.requested.has(PLAYLISTS_STREAM);
	const wantsItems = ctx.requested.has(PLAYLIST_ITEMS_STREAM);
	if (!(wantsPlaylists || wantsItems)) {
		return;
	}
	const playlistsDir = join(root, "playlists");
	const indexPath = join(playlistsDir, "playlists.csv");
	const text = await readTextIf(indexPath);
	const playlistsFact = coverage.get(PLAYLISTS_STREAM);
	const itemsFact = coverage.get(PLAYLIST_ITEMS_STREAM);
	if (playlistsFact) playlistsFact.expected_file_present = Boolean(text);
	if (!text) {
		if (itemsFact) itemsFact.expected_file_present = false;
		const message = `Playlists export was not found at the expected path (${indexPath}).`;
		if (wantsPlaylists) {
			await ctx.emit({
				type: "SKIP_RESULT",
				stream: PLAYLISTS_STREAM,
				reason: "file_not_found_in_export",
				message,
			});
		}
		if (wantsItems) {
			await ctx.emit({
				type: "SKIP_RESULT",
				stream: PLAYLIST_ITEMS_STREAM,
				reason: "file_not_found_in_export",
				message,
			});
		}
		return;
	}

	const rows = parseCsvRows(text);
	const [header, ...body] = rows;
	const columns = new Map((header ?? []).map((name, i) => [name.trim(), i]));
	if (playlistsFact)
		playlistsFact.enumerated_count = body.filter(
			(row) => !(row.length === 1 && row[0]?.trim() === ""),
		).length;
	for (const row of body) {
		if (row.length === 1 && row[0]?.trim() === "") {
			continue;
		}
		const record = buildPlaylistRecordFromCsvRow(row, columns);
		if (!record) {
			continue;
		}
		if (wantsPlaylists) {
			await ctx.emitRecord(PLAYLISTS_STREAM, { ...record });
			if (playlistsFact) playlistsFact.emitted_count += 1;
		}
	}

	if (!wantsItems) {
		return;
	}
	const itemFiles = listPlaylistItemFiles(playlistsDir);
	if (itemsFact) {
		itemsFact.expected_file_present = itemFiles.length > 0;
		itemsFact.enumerated_count = 0;
	}
	for (const file of itemFiles) {
		const itemText = await readTextIf(join(playlistsDir, file.name));
		if (!itemText) {
			continue;
		}
		const itemRows = parseCsvRows(itemText);
		const [itemHeader, ...itemBody] = itemRows;
		if (itemsFact)
			itemsFact.enumerated_count =
				(itemsFact.enumerated_count ?? 0) +
				itemBody.filter((row) => !(row.length === 1 && row[0]?.trim() === ""))
					.length;
		const itemColumns = new Map(
			(itemHeader ?? []).map((n, i) => [n.trim(), i]),
		);
		// The per-item file is named after the playlist, not keyed by its id;
		// derive a stable playlist_id from the filename since the item rows
		// carry no playlist identifier of their own.
		const derivedPlaylistId = hashId(`playlist_file|${file.name}`);
		for (const row of itemBody) {
			if (row.length === 1 && row[0]?.trim() === "") {
				continue;
			}
			const record = buildPlaylistItemRecordFromCsvRow(
				row,
				itemColumns,
				derivedPlaylistId,
			);
			if (!record) {
				continue;
			}
			await ctx.emitRecord(PLAYLIST_ITEMS_STREAM, { ...record });
			if (itemsFact) itemsFact.emitted_count += 1;
		}
	}
}

/**
 * Liked videos and Watch later are Takeout's own playlist export files
 * (Google's documented naming: "Liked videos-videos.csv" and
 * "Watch later-videos.csv" under playlists/), read with the shared
 * per-item CSV parser but mapped to their own record shapes rather than
 * playlist_items — see D2/D3 in CONTRACTS.md on stream granularity.
 */
async function collectNamedPlaylistStream(
	ctx: CollectContext,
	root: string,
	stream: typeof LIKES_STREAM | typeof WATCH_LATER_STREAM,
	fileName: string,
	coverage: Map<string, CoverageFact>,
): Promise<void> {
	if (!ctx.requested.has(stream)) {
		return;
	}
	const path = join(root, "playlists", fileName);
	const text = await readTextIf(path);
	const fact = coverage.get(stream);
	if (fact) fact.expected_file_present = Boolean(text);
	if (!text) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream,
			reason: "file_not_found_in_export",
			message: `${fileName} was not found at the expected path (${path}).`,
		});
		return;
	}
	const records =
		stream === LIKES_STREAM ? parseLikesCsv(text) : parseWatchLaterCsv(text);
	if (fact) fact.enumerated_count = records.length;
	for (const record of records) {
		await ctx.emitRecord(stream, { ...record });
		if (fact) fact.emitted_count += 1;
	}
}

const CURSOR_TIMESTAMP_RE =
	/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/u;

/**
 * Canonical UTC form of a cursor timestamp (`YYYY-MM-DDTHH:mm:ss.sssZ`, the
 * format the shared parser's fixture records carry), or undefined when the
 * value is not a real calendar time. Date.parse alone silently rolls an
 * impossible date (Jun 31) into the next month, and a saved offset form
 * misorders under lexicographic comparison, so components are round-tripped
 * and equivalent offset/legacy forms are normalized to UTC. A value with no
 * zone is rejected rather than read as local time.
 */
function canonicalCursorTimestamp(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const m = CURSOR_TIMESTAMP_RE.exec(value);
	if (!m) {
		return undefined;
	}
	const [year = 0, month = 1, day = 1, hour = 0, minute = 0, second = 0] = m
		.slice(1, 7)
		.map((part) => Number(part));
	const millisecond = Number((m[7] ?? "").padEnd(3, "0").slice(0, 3));
	const zone = m[8] ?? "Z";
	let offsetMinutes = 0;
	if (zone !== "Z") {
		const offsetHour = Number(zone.slice(1, 3));
		const offsetMinute = Number(zone.slice(4, 6));
		if (
			offsetMinute > 59 ||
			offsetHour > 14 ||
			(offsetHour === 14 && offsetMinute !== 0)
		) {
			return undefined;
		}
		offsetMinutes =
			(zone.startsWith("-") ? -1 : 1) * (offsetHour * 60 + offsetMinute);
	}
	const date = new Date(0);
	date.setUTCFullYear(year, month - 1, day);
	date.setUTCHours(hour, minute, second, millisecond);
	if (
		date.getUTCFullYear() !== year ||
		date.getUTCMonth() !== month - 1 ||
		date.getUTCDate() !== day ||
		date.getUTCHours() !== hour ||
		date.getUTCMinutes() !== minute ||
		date.getUTCSeconds() !== second ||
		date.getUTCMilliseconds() !== millisecond
	) {
		return undefined;
	}
	const canonical = new Date(
		date.getTime() - offsetMinutes * 60_000,
	).toISOString();
	return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(canonical)
		? canonical
		: undefined;
}

async function collectWatchHistory(
	ctx: CollectContext,
	root: string,
	streamState: { last_timestamp?: string } | undefined,
	coverage: Map<string, CoverageFact>,
): Promise<void> {
	if (!ctx.requested.has(WATCH_HISTORY_STREAM)) {
		return;
	}
	const path = join(root, "history", "watch-history.json");
	const json = (await readJsonIf(path)) as WatchHistoryEntry[] | null;
	const fact = coverage.get(WATCH_HISTORY_STREAM);
	if (fact) fact.expected_file_present = Array.isArray(json);
	if (!Array.isArray(json)) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: WATCH_HISTORY_STREAM,
			reason: "file_not_found_in_export",
			message: `Watch history was not found at the expected path (${path}).`,
		});
		return;
	}
	// A Takeout archive is a full snapshot, and a later archive can hold
	// entries no newer than the newest entry of an earlier one (history a
	// device uploads late, entries that share a timestamp). So every entry is
	// emitted on every run; ids derive from the entry's content, so an entry
	// imported before upserts itself. The cursor only records the latest
	// time seen.
	let latest = canonicalCursorTimestamp(streamState?.last_timestamp);
	if (fact) fact.enumerated_count = json.length;
	connectorDiagnostic("youtube_takeout", "watch_history_emit_start", {
		phase: "emit",
		pass: "emit",
		stream: WATCH_HISTORY_STREAM,
		total_items: json.length,
	});
	await ctx.emit({
		type: "PROGRESS",
		stream: WATCH_HISTORY_STREAM,
		message: `Reading ${json.length} YouTube watch history ${json.length === 1 ? "entry" : "entries"}`,
	});
	const adsLeftOut = adsLeftOutMessage(json);
	if (adsLeftOut) {
		await ctx.emit({
			type: "PROGRESS",
			stream: WATCH_HISTORY_STREAM,
			message: adsLeftOut,
		});
	}
	for (const entry of json) {
		const record = buildWatchHistoryRecordFromEntry(entry);
		if (!record) {
			continue;
		}
		await ctx.emitRecord(WATCH_HISTORY_STREAM, { ...record });
		if (fact) fact.emitted_count += 1;
		const watchedAt = canonicalCursorTimestamp(record.watched_at);
		if (watchedAt && (!latest || watchedAt > latest)) {
			latest = watchedAt;
		}
	}
	await ctx.emit({
		type: "STATE",
		stream: WATCH_HISTORY_STREAM,
		cursor: { last_timestamp: latest },
	});
}

runConnector({
	name: "youtube-takeout",
	validateRecord,
	async collect(ctx) {
		const importDir =
			process.env.YOUTUBE_TAKEOUT_DIR ||
			join(homedir(), ".pdpp", "imports", "youtube");

		const { root, sawZipOnly } = resolveExportRoot(importDir);
		if (!root) {
			const coverage = makeCoverageFacts(ctx);
			const message = sawZipOnly
				? `Found a .zip in ${importDir} but this connector reads an extracted export directory. Extract the Takeout archive and place its contents (or the "YouTube and YouTube Music" folder) in ${importDir}.`
				: `No Google Takeout "YouTube and YouTube Music" export found in ${importDir}. Request an export from https://takeout.google.com/, extract it, and place it there. Set YOUTUBE_TAKEOUT_DIR to use a different location.`;
			for (const stream of [
				PROFILE_STREAM,
				SUBSCRIPTIONS_STREAM,
				PLAYLISTS_STREAM,
				PLAYLIST_ITEMS_STREAM,
				LIKES_STREAM,
				WATCH_LATER_STREAM,
				WATCH_HISTORY_STREAM,
			]) {
				if (!ctx.requested.has(stream)) {
					continue;
				}
				const fact = coverage.get(stream);
				if (fact) fact.expected_file_present = false;
				await ctx.emit({
					type: "SKIP_RESULT",
					stream,
					reason: sawZipOnly ? "source_unreadable" : "file_not_found_in_export",
					message,
				});
			}
			await emitCoverageProgress(ctx, coverage.values());
			return;
		}

		let canonicalRoot: string;
		try {
			canonicalRoot = realpathSync(root);
		} catch {
			canonicalRoot = root;
		}
		const typedState = ctx.state as YoutubeState;
		const coverage = makeCoverageFacts(ctx);

		await collectProfile(ctx, canonicalRoot, coverage);
		await collectSubscriptions(ctx, canonicalRoot, coverage);
		await collectPlaylists(ctx, canonicalRoot, coverage);
		await collectNamedPlaylistStream(
			ctx,
			canonicalRoot,
			LIKES_STREAM,
			"Liked videos-videos.csv",
			coverage,
		);
		await collectNamedPlaylistStream(
			ctx,
			canonicalRoot,
			WATCH_LATER_STREAM,
			"Watch later-videos.csv",
			coverage,
		);
		await collectWatchHistory(
			ctx,
			canonicalRoot,
			typedState.watch_history,
			coverage,
		);
		await emitCoverageProgress(ctx, coverage.values());
	},
});
