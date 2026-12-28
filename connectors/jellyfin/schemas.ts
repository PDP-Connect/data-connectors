// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Zod schemas for Jellyfin stream records. Used for shape-check-before-emit
 * per docs/reference/connector-authoring-guide.md §3: records that don't match the
 * schema become SKIP_RESULT events instead of RECORD events.
 *
 * Jellyfin REST API shapes: User can query libraries (Views) and items
 * within libraries, with playback metadata (LastPlayedDate, PlayCount, Played;
 * playback fields are nullable when Jellyfin omits UserData).
 * No session-level history in core API; PlaybackReporting plugin optional for history.
 */

import { z } from "zod";
import { makeValidateRecord } from "../../packages/polyfill-connectors/src/schema-registry.ts";

// ISO datetime (YYYY-MM-DDTHH:MM:SS or with fractional seconds)
const ISO_DATETIME_RE =
	/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,7})?(Z|[+-]\d{2}:\d{2})?$/;

/**
 * Jellyfin libraries (Views) — root containers (Movies, TV Shows, Music, etc.).
 */
export const librariesSchema = z.object({
	id: z.string(),
	name: z.string(),
	collection_type: z.string().nullable(),
});

/**
 * Jellyfin items — media files (movies, TV episodes, songs, etc.) with playback metadata.
 *
 * last_played_date is null if absent or unreadable; null is not proof of no playback.
 * play_count and played are nullable when Jellyfin omits UserData; absence is
 * not evidence of zero playback.
 * image_url is optional for cover art; constructed from Jellyfin image endpoints.
 * provider_ids are external identifiers (IMDb, TVDB, TMDB) from Jellyfin's ProviderIds.
 * parent_id/series_id/season_id/album_id are the parent links Jellyfin reports
 * (ParentId/SeriesId/SeasonId/AlbumId); null when Jellyfin does not report one.
 */
export const itemsSchema = z.object({
	id: z.string(),
	library_id: z.string(),
	name: z.string(),
	type: z.string().nullable(),
	played: z.boolean().nullable(),
	play_count: z
		.number()
		.int()
		.nonnegative("play_count must be non-negative integer")
		.nullable(),
	last_played_date: z
		.string()
		.regex(ISO_DATETIME_RE, "last_played_date must be ISO-8601 datetime")
		.nullable(),
	image_url: z.string().nullable(),
	genres: z.array(z.string()),
	release_date: z
		.string()
		.regex(/^\d{4}-\d{2}-\d{2}$/, "release_date must be ISO-8601 date")
		.nullable(),
	provider_ids: z.record(z.string(), z.string()).nullable(),
	production_year: z.number().int().nullable(),
	parent_id: z.string().nullable(),
	series_id: z.string().nullable(),
	season_id: z.string().nullable(),
	album_id: z.string().nullable(),
});

// PDPP record validators (main export)
export const SCHEMAS: Record<string, z.ZodTypeAny> = {
	libraries: librariesSchema,
	items: itemsSchema,
};

export const validateRecord = makeValidateRecord(SCHEMAS);

// ─── Internal API Schema Validators (for unparsed API responses) ────────

export const JellyfinSystemInfoSchema = z.object({
	Id: z.string(),
	ServerName: z.string(),
	Version: z.string(),
});

export type JellyfinSystemInfo = z.infer<typeof JellyfinSystemInfoSchema>;

export const JellyfinViewSchema = z.object({
	Id: z.string(),
	Name: z.string(),
	CollectionType: z.string().nullable().optional(),
	PrimaryImageTag: z.string().nullable().optional(),
});

export const JellyfinItemSchema = z.object({
	Id: z.string(),
	Name: z.string(),
	Type: z.string().nullable().optional(),
	UserData: z
		.object({
			PlayCount: z.number().int().nonnegative().nullable().optional(),
			Played: z.boolean().nullable().optional(),
			LastPlayedDate: z.unknown().optional(),
		})
		.nullable()
		.optional(),
	Genres: z.array(z.string()).nullable().optional(),
	PremiereDate: z.string().nullable().optional(),
	ImageTags: z.record(z.string(), z.unknown()).nullable().optional(),
	ProviderIds: z.record(z.string(), z.any()).nullable().optional(),
	ProductionYear: z.number().int().nullable().optional(),
	ParentId: z.string().nullable().optional(),
	SeriesId: z.string().nullable().optional(),
	SeasonId: z.string().nullable().optional(),
	AlbumId: z.string().nullable().optional(),
});

export const JellyfinViewsResponseSchema = z.object({
	Items: z.array(JellyfinViewSchema),
});

export const JellyfinItemsResponseSchema = z.object({
	// One damaged item is passed on as it came, for the record check to refuse;
	// refusing the page here would hide every item after it on every sync.
	Items: z.array(
		z.union([
			JellyfinItemSchema,
			z.record(z.string(), z.unknown()),
			// Null, a text or a list: an item with nothing in it.
			z.unknown().transform((): Record<string, unknown> => ({})),
		]),
	),
	TotalRecordCount: z.number().int().optional(),
});

// Validators for API responses (used internally)
export function validateSystemInfo(data: unknown): JellyfinSystemInfo {
	return JellyfinSystemInfoSchema.parse(data);
}

export function validateViewsResponse(data: unknown) {
	return JellyfinViewsResponseSchema.parse(data);
}

export function validateItemsResponse(data: unknown) {
	return JellyfinItemsResponseSchema.parse(data);
}
