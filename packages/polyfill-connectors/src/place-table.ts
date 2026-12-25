// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * When a saved place may move on, and what a sync says at its end.
 *
 * Pure: no messages are sent here and nothing is read. A place belongs to one
 * list, or to several lists that are read together. It has one or more parts
 * (a calendar, an account, a year); a list without parts has one part.
 *
 * The rule behind the table: the app drops a new place beside a plain notice,
 * a failed list or a required key that was not read. So a sync that got
 * anywhere sends no notice. It says in its progress line why it stopped, and
 * its counts stay short.
 */

import type { EmittedMessage } from "@pdpp/connector-protocol";
import { moreToCome } from "./more-to-come.ts";

/** Dates in milliseconds, `until` not included. Null: no bound, all items. */
export interface Limits {
	readonly items: readonly string[] | null;
	readonly since: number | null;
	readonly until: number | null;
}

export const NO_LIMITS: Limits = { items: null, since: null, until: null };

export function contains(outer: Limits, inner: Limits): boolean {
	const { items, since, until } = outer;
	return (
		(since === null || (inner.since !== null && inner.since >= since)) &&
		(until === null || (inner.until !== null && inner.until <= until)) &&
		(items === null ||
			(inner.items?.every((item) => items.includes(item)) ?? false))
	);
}

const pick = (
	a: number | null,
	b: number | null,
	of: (a: number, b: number) => number,
): number | null => (a === null ? b : b === null ? a : of(a, b));

function overlap(a: Limits, b: Limits): Limits {
	return {
		items:
			a.items === null
				? b.items
				: a.items.filter((item) => b.items?.includes(item) ?? true),
		since: pick(a.since, b.since, Math.max),
		until: pick(a.until, b.until, Math.min),
	};
}

/** One part of a saved place. The table does not look into `at`. */
export interface SavedPart {
	readonly at: unknown;
	/** Everything within these was read. Null: from a version that did not note it. */
	readonly limits: Limits | null;
	/** A full read has begun and has not reached its end. */
	readonly reading: boolean;
}

/**
 * Whether a full read must begin. One that is under way goes on first, also
 * under other limits: an end date that moves every day would restart it for ever.
 */
export function needsFullRead(
	saved: SavedPart | undefined,
	asked: Limits,
): boolean {
	if (!saved) return true;
	if (saved.reading) return false;
	return saved.limits === null || !contains(saved.limits, asked);
}

/**
 * - `whole`: read to its end.
 * - `limit`: our own limit for one sync.
 * - `refused`: only this part, by the source, or one of its pages failed.
 * - `stopped`: a slow-down, an outage, a check or a sign-in. It ends the sync.
 */
export type PartEnd = "whole" | "limit" | "refused" | "stopped";

export interface PartResult {
	/** Every page listed as many entries as were sent, known, owed or left out. */
	readonly addsUp: boolean;
	readonly asked: Limits;
	/** What the part had when the sync began. */
	readonly before: SavedPart | undefined;
	readonly end: PartEnd;
	/** A full read began in this sync. */
	readonly fresh: boolean;
	/** Deletions that wait for the place. */
	readonly heldDeletions: number;
	readonly id: string;
	/** An entry was left out because of `asked`, here or by the source. */
	readonly leftOut: boolean;
	/** New rows or more depth. A new token alone is not a move. */
	readonly moved: boolean;
	/** Where this sync got to. */
	readonly reached: unknown;
}

/** The counts of one list. Lists on one place each have their own. */
export interface ListCount {
	/** Seen, but not stored. */
	readonly owed: number;
	/** Sent or already known. */
	readonly read: number;
	readonly stream: string;
}

/**
 * - `nothing`: the place and the counts say it all.
 * - `more`: `moreToCome`.
 * - `progress`: a progress line with the reason.
 * - `deferred`: the phone's form of `progress` and of short counts.
 * - `notice`: a plain notice or a failed list. The place would be lost beside it.
 */
export type Say = "nothing" | "more" | "progress" | "deferred" | "notice";

export interface PlaceDecision {
	readonly counts: readonly {
		readonly considered: number;
		readonly covered: number;
		readonly stream: string;
	}[];
	/** The parts to save, or null: send no place. */
	readonly place: Readonly<Record<string, SavedPart>> | null;
	/** Parts whose held deletions go out, just before the place. */
	readonly releaseDeletionsOf: readonly string[];
	/** The ids of the parts that were read to their end: required and read. */
	readonly requiredKeys: readonly string[];
	readonly say: Say;
	/** The part whose reason the person sees. */
	readonly because: string | null;
}

const RANK: Record<PartEnd, number> = {
	stopped: 3,
	refused: 2,
	limit: 1,
	whole: 0,
};

/** A part that does not add up ends like one that was refused. */
const endOf = (part: PartResult): PartEnd =>
	part.addsUp || part.end === "stopped" ? part.end : "refused";

/** Whether what this sync read of the part is worth a new place. */
const hasMoved = (part: PartResult): boolean =>
	part.addsUp &&
	(part.moved ||
		part.heldDeletions > 0 ||
		(part.fresh && part.end === "whole"));

function savedPart(part: PartResult): SavedPart | undefined {
	const { asked, before, end, fresh, leftOut, reached } = part;
	const ended = endOf(part) === "whole";
	if (!(hasMoved(part) || ended)) return before;
	const known = fresh ? NO_LIMITS : (before?.limits ?? null);
	return {
		at: reached,
		limits: leftOut && known ? overlap(known, asked) : known,
		reading: end !== "whole" && (fresh || (before?.reading ?? false)),
	};
}

export function decidePlace(
	parts: readonly PartResult[],
	lists: readonly ListCount[],
	host: { readonly phone: boolean },
): PlaceDecision {
	const worst = parts.reduce<PartResult | undefined>(
		(a, b) => (a && RANK[endOf(a)] >= RANK[endOf(b)] ? a : b),
		undefined,
	);
	const end = worst ? endOf(worst) : "whole";
	const because = worst && end !== "whole" ? worst.id : null;
	if (end !== "whole" && !parts.some(hasMoved))
		return {
			because,
			counts: [],
			place: null,
			releaseDeletionsOf: [],
			requiredKeys: [],
			say: "notice",
		};

	const place: Record<string, SavedPart> = {};
	for (const part of parts) {
		const saved = savedPart(part);
		if (saved) place[part.id] = saved;
	}
	const cut = end === "stopped" || end === "refused";
	const owes = lists.some((list) => list.owed > 0);
	const say: Say =
		end === "limit"
			? "more"
			: host.phone && (cut || owes)
				? "deferred"
				: cut
					? "progress"
					: "nothing";
	// The phone drops the place beside short counts, so there the notice speaks.
	const silent = host.phone && (cut || owes);
	return {
		because,
		counts: silent
			? []
			: lists.map(({ owed, read, stream }) => ({
					considered: read + owed + (cut ? 1 : 0),
					covered: read,
					stream,
				})),
		place,
		releaseDeletionsOf: parts
			.filter((part) => part.heldDeletions > 0 && part.addsUp)
			.map((part) => part.id),
		requiredKeys: parts
			.filter((part) => endOf(part) === "whole")
			.map((part) => part.id),
		say,
	};
}

export interface PlaceWords {
	/** Why the sync ended where it did, or what is still missing. */
	readonly message: string;
	readonly reason: `${string}_deferred`;
}

/**
 * The decision as messages, in the order in which they are sent. The held
 * deletions go out before them. For `notice` there are none: the connector
 * sends its own notice, or reports the failed list.
 *
 * The first list carries the place. A line about the end names every list,
 * because each of them is unfinished.
 */
export function placeMessages(
	decision: PlaceDecision,
	lists: readonly ListCount[],
	cursor: unknown,
	{ message, reason }: PlaceWords,
): EmittedMessage[] {
	const [first] = lists;
	const { counts, place, requiredKeys, say } = decision;
	if (!(place && first)) return [];
	const owner = first.stream;
	const messages: EmittedMessage[] = [
		{ type: "STATE", stream: owner, cursor } as EmittedMessage,
	];
	for (const { read, stream } of lists) {
		if (say === "more")
			messages.push(
				moreToCome({
					boundary: owner,
					message,
					positionSaved: true,
					read,
					reason,
					stream,
				}),
			);
		if (say === "progress")
			messages.push({ type: "PROGRESS", stream, message });
		if (say === "deferred")
			messages.push({
				type: "SKIP_RESULT",
				stream,
				reason,
				message,
				recovery_hint: { action: "retry_by_runtime", retryable: true },
			});
	}
	for (const { considered, covered, stream } of counts)
		messages.push({
			type: "DETAIL_COVERAGE",
			stream,
			state_stream: owner,
			required_keys: [...requiredKeys],
			hydrated_keys: [...requiredKeys],
			considered,
			covered,
		} as EmittedMessage);
	return messages;
}
