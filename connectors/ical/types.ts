// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Shared types for the iCal connector. Kept out of index.ts so the pure
// parsers in parsers.ts can import them without pulling in the runtime
// entry point or fetch/fs wiring.

export interface IcsAttendee {
	email: string;
	name: string | null;
	role: string | null;
}

/** A date or date-time as written, with the zone that it names. */
export interface IcsTime {
	tzid: string | null;
	value: string;
}

export interface IcsEvent {
	added_dates?: IcsTime[];
	all_day?: boolean;
	attendees: IcsAttendee[];
	calendar_name: string;
	description?: string;
	duration?: string;
	end?: string | null;
	end_tzid?: string | null;
	excluded_dates?: IcsTime[];
	/** LAST-MODIFIED, as written: UTC in a form that sorts by time. */
	last_modified?: string;
	/** The last UID line, a reminder's included: older versions used it. */
	last_uid?: string;
	location?: string;
	organizer_email?: string;
	/** The occurrence of a series that this event replaces. */
	recurrence?: IcsTime | null;
	rrule?: string;
	/** SEQUENCE: grows when the organizer changes the event. */
	sequence?: number;
	start?: string | null;
	start_tzid?: string | null;
	status?: string;
	summary?: string;
	uid?: string;
}

export interface IcsSource {
	/** When the file was written; null for a subscription. */
	modified: number | null;
	name: string;
	text: string;
}

export interface CalendarSketch {
	digests: string[];
	truncated: boolean;
	missed: number;
}

export interface IcalState {
	events?: {
		/** Calendar name by file name (without a copy number) and title. */
		calendars?: Record<string, string>;
		/** Bounded local UID sketches, keyed by a digest of the canonical label. */
		calendarDigests?: Record<string, CalendarSketch>;
		latest_start?: string;
		/** Record id and start of each event, by calendar, UID and occurrence. */
		placed?: Record<string, [id: string, start: string]>;
		/** Records of an earlier version that wait for their new ones, by id: the
		 *  start, and the ids of the records that take their place. */
		replacing?: Record<string, [start: string, by: string[]]>;
	};
}

/** One parsed key/value line from inside a VEVENT block. */
export interface IcsLine {
	isDateOnly: boolean;
	name: string;
	params: Record<string, string | undefined>;
	value: string;
}

/** Shape emitted on the `events` stream. */
export interface IcsEventOut {
	added_dates: string[];
	all_day: boolean;
	attendees: IcsAttendee[];
	calendar_name: string;
	description: string | null;
	end: string | null;
	end_tzid: string | null;
	excluded_dates: string[];
	id: string;
	location: string | null;
	organizer_email: string | null;
	recurrence_id: string | null;
	rrule: string | null;
	start: string;
	start_tzid: string | null;
	status: string | null;
	summary: string | null;
	uid: string;
}
