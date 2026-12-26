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
 * Streams, under "YouTube and YouTube Music/":
 *   - profile             channels/channel.csv
 *   - subscriptions       subscriptions/subscriptions.csv
 *   - playlists           playlists/playlists.csv
 *   - playlist_items      playlists/<title>-videos.csv or <title> videos.csv
 *   - likes               playlists/Liked videos-videos.csv
 *   - watch_later         playlists/Watch later-videos.csv
 *   - watch_history       history/watch-history.json (shared parser, same
 *                         file as google_takeout.youtube_watch_history)
 *
 * Where the CSV paths and columns come from: see parsers.ts.
 *
 * Accepts either a .zip archive (as downloaded from Takeout) or an
 * already-extracted directory in YOUTUBE_TAKEOUT_DIR, following the
 * manual_or_upload pattern of connectors/strava and connectors/google_maps.
 */

import { isMainModule } from "@pdpp/connector-protocol";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { connectorDiagnostic } from "../../packages/polyfill-connectors/src/connector-diagnostic.ts";
import type { CollectContext } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { runConnector } from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import {
	ExportFileError,
	NoListError,
	readJsonList,
} from "../../packages/polyfill-connectors/src/json-list.ts";
import {
	adsLeftOutMessage,
	isAdEntry,
	type WatchHistoryEntry,
} from "../../packages/polyfill-connectors/src/youtube-watch-history.ts";
import {
	buildLikeRecordFromCsvRow,
	buildPlaylistItemRecordFromCsvRow,
	buildPlaylistRecordFromCsvRow,
	buildProfileRecordFromChannelCsvRow,
	buildSubscriptionRecordFromCsvRow,
	buildWatchHistoryRecordFromEntry,
	buildWatchLaterRecordFromCsvRow,
	hashId,
	parseCsvTable,
	playlistFileTitle,
	playlistIdForFile,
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
	for (const fact of sorted) {
		const total = fact.enumerated_count ?? 0;
		const skipped = total - fact.emitted_count;
		if (skipped > 0) {
			await ctx.emit({
				type: "SKIP_RESULT",
				stream: fact.stream,
				reason: "records_unreadable",
				message: `Skipped ${skipped} of ${total} ${total === 1 ? "entry" : "entries"} in your export that couldn't be read.`,
			});
		}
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
	// Google's zip unpacks to Takeout/YouTube and YouTube Music/…; the person
	// can place the Takeout folder, the YouTube folder or its contents here.
	// With more than one there, Takeout is the later download.
	const root = [
		join(importDir, "Takeout", "YouTube and YouTube Music"),
		join(importDir, "YouTube and YouTube Music"),
	].find((path) => existsSync(path));
	if (root) {
		return { root, sawZipOnly: false };
	}
	if (
		["history", "subscriptions", "playlists", "channels"].some((name) =>
			existsSync(join(importDir, name)),
		)
	) {
		return { root: importDir, sawZipOnly: false };
	}
	try {
		return {
			root: null,
			sawZipOnly: readdirSync(importDir).some((name) =>
				name.toLowerCase().endsWith(".zip"),
			),
		};
	} catch {
		return { root: null, sawZipOnly: false };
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
	const path = join(root, "channels", "channel.csv");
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
	const { columns, rows } = parseCsvTable(text);
	if (fact) fact.enumerated_count = rows.length;
	for (const row of rows) {
		const record = buildProfileRecordFromChannelCsvRow(row, columns, null);
		if (!record) {
			continue;
		}
		await ctx.emitRecord(PROFILE_STREAM, { ...record });
		if (fact) fact.emitted_count += 1;
	}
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
	const { columns, rows } = parseCsvTable(text);
	if (fact) fact.enumerated_count = rows.length;
	for (const row of rows) {
		const record = buildSubscriptionRecordFromCsvRow(row, columns);
		if (!record) {
			continue;
		}
		await ctx.emitRecord(SUBSCRIPTIONS_STREAM, { ...record });
		if (fact) fact.emitted_count += 1;
	}
}

const LIKES_TITLE = "Liked videos";
const WATCH_LATER_TITLE = "Watch later";

/** Likes and Watch later are streams of their own, not playlists of the owner's. */
function isNamedList(title: string | null): boolean {
	return title === LIKES_TITLE || title === WATCH_LATER_TITLE;
}

/** The per-playlist files of the export, each with the title in its name. */
function listPlaylistFiles(
	playlistsDir: string,
): { fileName: string; numbered: boolean; title: string }[] {
	try {
		return readdirSync(playlistsDir).flatMap((fileName) => {
			const file = playlistFileTitle(fileName);
			return file ? [{ fileName, ...file }] : [];
		});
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

	const { columns, rows } = parseCsvTable(text);
	const playlists = rows.flatMap(
		(row) => buildPlaylistRecordFromCsvRow(row, columns) ?? [],
	);
	if (wantsPlaylists) {
		if (playlistsFact) playlistsFact.enumerated_count = rows.length;
		for (const record of playlists) {
			await ctx.emitRecord(PLAYLISTS_STREAM, { ...record });
			if (playlistsFact) playlistsFact.emitted_count += 1;
		}
	}

	if (!wantsItems) {
		return;
	}
	const itemFiles = listPlaylistFiles(playlistsDir)
		.filter(({ numbered, title }) => numbered || !isNamedList(title))
		.map(({ fileName }) => fileName);
	const ownPlaylists = playlists.filter(({ title }) => !isNamedList(title));
	if (itemFiles.length === 0 && ownPlaylists.length > 0) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: PLAYLIST_ITEMS_STREAM,
			reason: "file_not_found_in_export",
			message: `Your export lists ${ownPlaylists.length} ${ownPlaylists.length === 1 ? "playlist" : "playlists"}, but no file with the videos in ${ownPlaylists.length === 1 ? "it" : "them"} was found.`,
		});
	}
	if (itemsFact) {
		itemsFact.expected_file_present = itemFiles.length > 0;
		itemsFact.enumerated_count = 0;
	}
	let unidentified = 0;
	let unreadableFiles = 0;
	for (const fileName of itemFiles) {
		const itemText = await readTextIf(join(playlistsDir, fileName));
		if (!itemText) {
			// An empty file was read; it has no videos.
			if (itemText === null) unreadableFiles += 1;
			continue;
		}
		const items = parseCsvTable(itemText);
		if (!items.columns.has("video id")) {
			unreadableFiles += 1;
			continue;
		}
		if (itemsFact)
			itemsFact.enumerated_count =
				(itemsFact.enumerated_count ?? 0) + items.rows.length;
		const playlistId = playlistIdForFile(fileName, playlists);
		if (playlistId === null && items.rows.length > 0) {
			unidentified += 1;
		}
		for (const row of items.rows) {
			const record = buildPlaylistItemRecordFromCsvRow(
				row,
				items.columns,
				playlistId ?? hashId(`playlist_file|${fileName}`),
			);
			if (!record) {
				continue;
			}
			await ctx.emitRecord(PLAYLIST_ITEMS_STREAM, { ...record });
			if (itemsFact) itemsFact.emitted_count += 1;
		}
	}
	if (unreadableFiles > 0) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: PLAYLIST_ITEMS_STREAM,
			reason: "records_unreadable",
			message: `Could not read ${unreadableFiles} playlist item file(s). Readable files were imported; retry with a complete readable export.`,
			recovery_hint: { action: "retry_by_runtime", retryable: true },
		});
	}
	if (unidentified > 0) {
		await ctx.emit({
			type: "SKIP_RESULT",
			stream: PLAYLIST_ITEMS_STREAM,
			reason: "playlist_not_identified",
			message: `The videos of ${unidentified} ${unidentified === 1 ? "playlist" : "playlists"} were imported without a link to the playlist, because the export doesn't say which playlist they belong to.`,
		});
	}
}

/**
 * Liked videos and Watch later are Takeout's own playlist export files
 * ("Liked videos-videos.csv" and "Watch later-videos.csv" under playlists/,
 * or with a space instead of the hyphen), read with the shared
 * per-item CSV parser but mapped to their own record shapes rather than
 * playlist_items — see D2/D3 in CONTRACTS.md on stream granularity.
 */
async function collectNamedPlaylistStream(
	ctx: CollectContext,
	root: string,
	stream: typeof LIKES_STREAM | typeof WATCH_LATER_STREAM,
	title: typeof LIKES_TITLE | typeof WATCH_LATER_TITLE,
	coverage: Map<string, CoverageFact>,
): Promise<void> {
	if (!ctx.requested.has(stream)) {
		return;
	}
	const playlistsDir = join(root, "playlists");
	const fileName =
		listPlaylistFiles(playlistsDir).find(
			(file) => !file.numbered && file.title === title,
		)?.fileName ?? `${title}-videos.csv`;
	const path = join(playlistsDir, fileName);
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
	const build =
		stream === LIKES_STREAM
			? buildLikeRecordFromCsvRow
			: buildWatchLaterRecordFromCsvRow;
	const { columns, rows } = parseCsvTable(text);
	if (fact) fact.enumerated_count = rows.length;
	for (const row of rows) {
		const record = build(row, columns);
		if (!record) {
			continue;
		}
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

const DAMAGED_WATCH_HISTORY = {
	type: "SKIP_RESULT",
	stream: WATCH_HISTORY_STREAM,
	reason: "export_file_damaged",
	message: "This file is damaged or incomplete. Download the export again.",
} as const;

function readWatchHistory(path: string): AsyncGenerator<WatchHistoryEntry> {
	return readJsonList(
		path,
		undefined,
		() => {},
	) as AsyncGenerator<WatchHistoryEntry>;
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
	const fact = coverage.get(WATCH_HISTORY_STREAM);
	// The file can be larger than the memory. So it is read twice, one entry
	// at a time: first to count what the person is told before the import,
	// then to import. A damaged file gives the entries before the damage.
	let total = 0;
	let ads = 0;
	try {
		for await (const entry of readWatchHistory(path)) {
			total += 1;
			if (isAdEntry(entry)) ads += 1;
		}
	} catch (error) {
		if (!(error instanceof NoListError || error instanceof ExportFileError)) {
			throw error;
		}
		if (total === 0) {
			const damaged = error instanceof ExportFileError && error.damaged;
			if (fact) fact.expected_file_present = damaged;
			await ctx.emit(
				damaged
					? DAMAGED_WATCH_HISTORY
					: {
							type: "SKIP_RESULT",
							stream: WATCH_HISTORY_STREAM,
							reason: "file_not_found_in_export",
							message: `Watch history was not found at the expected path (${path}).`,
						},
			);
			return;
		}
	}
	if (fact) fact.expected_file_present = true;
	// A Takeout archive is a full snapshot, and a later archive can hold
	// entries no newer than the newest entry of an earlier one (history a
	// device uploads late, entries that share a timestamp). So every entry is
	// emitted on every run; ids derive from the entry's content, so an entry
	// imported before upserts itself. The cursor only records the latest
	// time seen.
	let latest = canonicalCursorTimestamp(streamState?.last_timestamp);
	// Ads are left out on purpose, so they do not count as unreadable.
	if (fact) fact.enumerated_count = total - ads;
	connectorDiagnostic("youtube_takeout", "watch_history_emit_start", {
		phase: "emit",
		pass: "emit",
		stream: WATCH_HISTORY_STREAM,
		total_items: total,
	});
	await ctx.emit({
		type: "PROGRESS",
		stream: WATCH_HISTORY_STREAM,
		message: `Reading ${total} YouTube watch history ${total === 1 ? "entry" : "entries"}`,
	});
	const adsLeftOut = adsLeftOutMessage(ads);
	if (adsLeftOut) {
		await ctx.emit({
			type: "PROGRESS",
			stream: WATCH_HISTORY_STREAM,
			message: adsLeftOut,
		});
	}
	try {
		for await (const entry of readWatchHistory(path)) {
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
	} catch (error) {
		if (!(error instanceof ExportFileError)) {
			throw error;
		}
		await ctx.emit(
			error.damaged
				? DAMAGED_WATCH_HISTORY
				: {
						type: "SKIP_RESULT",
						stream: WATCH_HISTORY_STREAM,
						reason: "export_file_unreadable",
						message: error.message,
					},
		);
		return;
	}
	await ctx.emit({
		type: "STATE",
		stream: WATCH_HISTORY_STREAM,
		cursor: { last_timestamp: latest },
	});
}

export async function collectYoutubeTakeout(
	ctx: CollectContext,
	importDir: string,
): Promise<void> {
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
		LIKES_TITLE,
		coverage,
	);
	await collectNamedPlaylistStream(
		ctx,
		canonicalRoot,
		WATCH_LATER_STREAM,
		WATCH_LATER_TITLE,
		coverage,
	);
	await collectWatchHistory(
		ctx,
		canonicalRoot,
		typedState.watch_history,
		coverage,
	);
	await emitCoverageProgress(ctx, coverage.values());
}

if (isMainModule(import.meta.url)) {
	runConnector({
		name: "youtube-takeout",
		validateRecord,
		collect: (ctx) =>
			collectYoutubeTakeout(
				ctx,
				process.env.YOUTUBE_TAKEOUT_DIR ||
					join(homedir(), ".pdpp", "imports", "youtube"),
			),
	});
}
