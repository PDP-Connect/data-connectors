// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Shapes for the Google Takeout connector. Extracted from index.ts so
// parsers.ts and tests can import them without pulling in runtime entry.

export interface GoogleActivityEntry {
	activity?: Array<{ activity?: Array<{ type?: string }> }>;
}

export interface LocationPoint {
	accuracy?: number | null;
	activity?: GoogleActivityEntry["activity"];
	altitude?: number | null;
	latitudeE7?: number;
	longitudeE7?: number;
	timestamp?: string;
	timestampMs?: string;
	velocity?: number | null;
}

export interface LocationFile {
	locations?: LocationPoint[];
}

export interface WatchHistoryEntry {
	details?: Array<{ name?: string }>;
	subtitles?: Array<{ name?: string; url?: string }>;
	time?: string;
	title?: string;
	titleUrl?: string;
}

export interface SearchHistoryEntry {
	header?: string;
	time?: string;
	title?: string;
	titleUrl?: string;
}

/** Former photo id → [its event time, every current id taking its place]. */
export type PhotoReplacements = Record<
	string,
	[eventTime: string, by: string[]]
>;

export interface StreamTimestampState {
	/**
	 * Photos only: ids of the records stored with their date, place and title.
	 * A later export can hold just an album copy, without these details.
	 */
	ids_with_details?: string[];
	/**
	 * Photos only: ids of files over 25 MiB that are stored without their
	 * details. The server keeps such a record when its details come without the file.
	 */
	large_ids_without_details?: string[];
	last_timestamp?: string;
	/** Photos only: record ids whose originals the service refused for size; retried next run. */
	pending_photo_ids?: string[];
	/** Photos only: identity transitions waiting for all new records in one sync. */
	replacing?: PhotoReplacements;
}

export interface PhotoMetadataFile {
	creationTime?: { formatted?: string; timestamp?: string };
	description?: string;
	geoData?: {
		latitude?: number;
		longitude?: number;
		altitude?: number;
	};
	geoDataExif?: {
		latitude?: number;
		longitude?: number;
		altitude?: number;
	};
	imageViews?: number;
	photoTakenTime?: { formatted?: string; timestamp?: string };
	title?: string;
}

export interface GoogleTakeoutState {
	location_history?: StreamTimestampState;
	photos?: StreamTimestampState;
	search_history?: StreamTimestampState;
	youtube_watch_history?: StreamTimestampState;
}

export interface LocationRecord {
	accuracy_meters: number | null;
	activity_type: string | null;
	altitude_m: number | null;
	id: string;
	latitude: number | null;
	longitude: number | null;
	timestamp: string;
	velocity_mps: number | null;
}

export interface WatchHistoryRecord {
	channel_name: string | null;
	channel_url: string | null;
	id: string;
	video_title: string | null;
	video_url: string | null;
	watched_at: string;
}

export interface SearchRecord {
	id: string;
	product: string | null;
	query: string;
	timestamp: string;
}

export interface BlobRef {
	blob_id: string;
	mime_type: string;
	sha256: string;
	size_bytes: number;
}

export type PhotoHydrationStatus =
	| "failed"
	| "hydrated"
	| "skipped_too_large"
	| "unavailable";

export interface PhotoRecord {
	altitude: number | null;
	blob_ref: BlobRef | null;
	content_sha256: string | null;
	description: string | null;
	event_time: string;
	filename: string;
	hydration_error: string | null;
	hydration_status: PhotoHydrationStatus;
	id: string;
	latitude: number | null;
	longitude: number | null;
	size_bytes: number | null;
	title: string | null;
}
