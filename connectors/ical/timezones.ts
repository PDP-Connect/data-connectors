// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Turns the local time of a calendar event into an instant. A TZID names
// either a zone of the IANA database, which the platform knows, or a zone that
// the calendar itself describes in a VTIMEZONE block (Outlook's "Central
// Standard Time" is one).

/** Local wall-clock time, as the UTC milliseconds of the same digits. */
type WallMs = number;

/** A zone's UTC offset in milliseconds before and after a wall-clock time. */
export type Zone = (wall: WallMs) => number | null;

const DAY_MS = 86_400_000;
const UTC_OFFSET_RE = /^([+-])(\d{2})(\d{2})(\d{2})?$/;
const BYDAY_RE = /^([+-]?[1-5])(SU|MO|TU|WE|TH|FR|SA)$/;
const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

const platformZones = new Map<string, Zone | null>();

/** The platform's zone for an IANA name, or null when it knows none. */
export function platformZone(tzid: string): Zone | null {
	const known = platformZones.get(tzid);
	if (known !== undefined) return known;
	const zone = makePlatformZone(tzid);
	platformZones.set(tzid, zone);
	return zone;
}

function makePlatformZone(tzid: string): Zone | null {
	let format: Intl.DateTimeFormat;
	try {
		format = new Intl.DateTimeFormat("en-US", {
			timeZone: tzid,
			calendar: "gregory",
			hourCycle: "h23",
			year: "numeric",
			month: "numeric",
			day: "numeric",
			hour: "numeric",
			minute: "numeric",
			second: "numeric",
		});
	} catch {
		return null;
	}
	const offsetAt = (instant: number): number => {
		const part: Record<string, number> = {};
		for (const { type, value } of format.formatToParts(instant)) {
			part[type] = Number(value);
		}
		return (
			Date.UTC(
				part.year ?? 0,
				(part.month ?? 1) - 1,
				part.day,
				part.hour,
				part.minute,
				part.second,
			) - instant
		);
	};
	return (wall) => {
		// RFC 5545 section 3.3.5: a time that occurs twice is the first one, and a
		// time that a clock change skips uses the offset before the change.
		const before = offsetAt(wall - DAY_MS);
		if (offsetAt(wall - before) === before) return before;
		const after = offsetAt(wall + DAY_MS);
		return offsetAt(wall - after) === after ? after : before;
	};
}

/** One STANDARD or DAYLIGHT block of a VTIMEZONE. */
export interface Observance {
	from: number | null;
	rrule: string | null;
	starts: WallMs[];
	to: number | null;
}

export function parseUtcOffset(value: string): number | null {
	const match = UTC_OFFSET_RE.exec(value);
	if (!match) return null;
	const [, sign, hours, minutes, seconds] = match;
	const total =
		Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds ?? 0);
	return (sign === "-" ? -total : total) * 1000;
}

/** "The nth weekday of a month", the only yearly rule that zones use. */
function yearlyOnset(
	rrule: string,
): ((year: number, first: WallMs) => WallMs | null) | null {
	const rule = new Map(
		rrule.split(";").map((part) => {
			const [key = "", value = ""] = part.toUpperCase().split("=");
			return [key, value] as const;
		}),
	);
	for (const key of rule.keys()) {
		if (
			!["FREQ", "INTERVAL", "BYMONTH", "BYDAY", "UNTIL", "WKST"].includes(key)
		)
			return null;
	}
	const month = Number(rule.get("BYMONTH"));
	const day = BYDAY_RE.exec(rule.get("BYDAY") ?? "");
	if (
		rule.get("FREQ") !== "YEARLY" ||
		(rule.get("INTERVAL") ?? "1") !== "1" ||
		!(month >= 1 && month <= 12) ||
		!day
	)
		return null;
	const nth = Number(day[1]);
	const weekday = WEEKDAYS.indexOf(day[2] ?? "");
	const lastYear = Number(rule.get("UNTIL")?.slice(0, 4) ?? 9999);
	return (year, first) => {
		if (year > lastYear) return null;
		const edge =
			nth > 0 ? Date.UTC(year, month - 1, 1) : Date.UTC(year, month, 0);
		const gap = weekday - new Date(edge).getUTCDay();
		const nearest = nth > 0 ? (gap + 7) % 7 : -((7 - gap) % 7);
		const onset =
			edge +
			(nearest + 7 * (nth > 0 ? nth - 1 : nth + 1)) * DAY_MS +
			(((first % DAY_MS) + DAY_MS) % DAY_MS);
		return onset >= first ? onset : null;
	};
}

/** The zone that a VTIMEZONE block describes, or null when it cannot be used. */
export function describedZone(observances: readonly Observance[]): Zone | null {
	const rules = observances.map((observance) => ({
		...observance,
		yearly: observance.rrule === null ? null : yearlyOnset(observance.rrule),
	}));
	if (
		rules.length === 0 ||
		rules.some(
			(rule) =>
				rule.from === null ||
				rule.to === null ||
				rule.starts.length === 0 ||
				(rule.rrule !== null && rule.yearly === null),
		)
	)
		return null;
	return (wall) => {
		const year = new Date(wall).getUTCFullYear();
		const onsets = rules.flatMap((rule) =>
			[
				...rule.starts,
				...[year - 1, year].map(
					(y) => rule.yearly?.(y, rule.starts[0] ?? 0) ?? null,
				),
			].flatMap((at) => (at === null ? [] : [{ at, rule }])),
		);
		onsets.sort((a, b) => a.at - b.at);
		const current = onsets.findLast(({ at }) => at <= wall);
		if (!current) return onsets[0]?.rule.from ?? null;
		const { from, to } = current.rule;
		// A clock change forward skips the times just after it.
		const skipped = (to ?? 0) - (from ?? 0);
		return wall < current.at + skipped ? from : to;
	};
}
