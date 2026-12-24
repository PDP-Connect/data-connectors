// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The way to delete a record that was stored in an earlier run.
 *
 * "It is not in the answer" does not mean "it was deleted": the answer can be
 * short, renamed, empty, cut off, or from another account. So a connector does
 * not subtract lists and has no call that deletes an id. It hands over what it
 * read, and this module decides, sends the deletions and says what it held.
 *
 *     runConnector({ isTombstone: isRecordDeletion, ... })
 *
 *     const deletions = openDeletions({ ...ctx, validateRecord });
 *     await deletions.emitRecord("likes", record);     // or noteUnchanged()
 *     const { position, held } = await deletions.settleList(
 *       "likes", savedPosition, { owner, listed, unreadable, end });
 *
 * `isRecordDeletion` is true only for rows made here, so a row that a
 * connector marks itself is never sent as a deletion.
 *
 * Send the records of a stream first, then its deletions, then its STATE.
 */

import type {
	CollectContext,
	RecordData,
	ValidateRecord,
} from "./connector-runtime.ts";
import type { ListEnd } from "./list-end.ts";

/** More missing ids than this, and more than half, is a sudden drop. */
const SUDDEN_DROP = 5;

/**
 * What each proof of a list's end is worth for a deletion. A read that joined
 * an earlier one is complete, but it did not read the older part, so it cannot
 * say what is missing there.
 */
const PROOFS: Record<
	Extract<ListEnd, { kind: "proven" }>["proof"],
	{ readWhole: boolean; saysEmpty: boolean }
> = {
	empty_state: { readWhole: true, saysEmpty: true },
	end_signal: { readWhole: true, saysEmpty: false },
	joined_to_proven_read: { readWhole: false, saysEmpty: false },
	// Not "you have none": a total that was read wrongly is often 0.
	total: { readWhole: true, saysEmpty: false },
};

/** What a connector read, for one list of one owner. */
export interface ListRead {
	/**
	 * Asks about each missing id separately, for example with a lookup, and
	 * returns those that are certainly gone. The others are kept. This replaces
	 * the checks on an empty list and on a sudden drop, not the others.
	 */
	confirmGone?: (
		missing: readonly string[],
	) => ReadonlySet<string> | Promise<ReadonlySet<string>>;
	/**
	 * For a list read in parts, such as days: whether this read shows the id.
	 * Give it too when an id tells its date. Then a deletion made while the
	 * request was narrower arrives once the request is wide again.
	 */
	covers?: (id: string) => boolean;
	/**
	 * How the list ended. `one_answer` is a list that is never paged and has no
	 * total: there is no end to prove, and it can still be cut short. An id is
	 * then deleted only when two reads in a row lack it.
	 */
	end: ListEnd | "one_answer";
	/**
	 * Fields that the runtime needs to place a deletion in the requested dates,
	 * so the consent time field. Needed when a request can carry a time range.
	 */
	fieldsOf?: (id: string) => RecordData;
	/** The ids of all rows the source listed, also those that did not change. */
	listed: ReadonlySet<string>;
	/**
	 * Whose list this is: the account's id at the source, one that does not
	 * change, or null when it was not read. For a list that sits inside a record
	 * (the reactions of a message), the id of that record.
	 */
	owner: string | null;
	/** Rows the source listed whose id could not be read. */
	unreadable: number;
}

/** Why ids that the source no longer lists were kept. */
export type HeldReason =
	| "account_unknown"
	| "empty_without_empty_state"
	| "not_read_whole"
	| "host_takes_no_deletions"
	| "narrowed"
	| "not_confirmed"
	| "not_sent"
	| "rows_unreadable"
	| "sudden_drop";

export interface ListOutcome {
	deleted: readonly string[];
	held: HeldReason | null;
	heldCount: number;
	/** To save in the stream's STATE. It has one list per owner. */
	position: SavedLists;
}

interface SavedList {
	ids: string[];
	/** Ids that the last read lacked, when one read is not enough. */
	missed?: string[];
	/** The dates that were asked for when `ids` was listed. */
	since?: string;
	until?: string;
}

export type SavedLists = Record<string, SavedList>;

/** A record as the source sent it, and the field in which it says "deleted". */
export interface SourceMark {
	field: string;
	row: Readonly<Record<string, unknown>>;
	value: string | true;
}

export interface Deletions {
	/** Sends a record, and remembers that it is stored under this id. */
	emitRecord(stream: string, data: RecordData): Promise<void>;
	/**
	 * Deletes `record` if the source's own row marks it deleted. Returns whether
	 * a deletion was sent.
	 */
	markedBySource(
		stream: string,
		record: RecordData & { id: string },
		mark: SourceMark,
	): Promise<boolean>;
	/** Remembers an id that was read again and not sent, being unchanged. */
	noteUnchanged(stream: string, id: string): void;
	/**
	 * Deletes `old`, now stored under `newId`. Call it after the new record: if
	 * that one was not stored in this run, because it was rejected or is outside
	 * the request, `old` is the only copy and stays. Returns whether a deletion
	 * was sent.
	 */
	replaced(
		stream: string,
		old: RecordData & { id: string },
		newId: string,
	): Promise<boolean>;
	/** Compares a list with the saved one and deletes what is certainly gone. */
	settleList(
		stream: string,
		position: unknown,
		read: ListRead,
	): Promise<ListOutcome>;
}

const deletionRows = new WeakSet<object>();

/** The connector's `isTombstone`. */
export function isRecordDeletion(_stream: string, data: RecordData): boolean {
	return deletionRows.has(data);
}

export function openDeletions(
	ctx: Pick<CollectContext, "emitRecord" | "isRecordSelected" | "requested"> & {
		/** False on a host that takes no deletions, such as the phone. */
		canDeleteRecords?: boolean;
		validateRecord: ValidateRecord;
	},
): Deletions {
	const stored = new Map<string, Set<string>>();
	const isStored = (stream: string, id: string): boolean =>
		stored.get(stream)?.has(id) ?? false;
	const noteStored = (stream: string, id: string): void => {
		const ids = stored.get(stream) ?? new Set<string>();
		stored.set(stream, ids.add(id));
	};
	const isSelected = (stream: string, data: RecordData): boolean =>
		ctx.isRecordSelected?.(stream, data) ?? true;

	const send = async (
		stream: string,
		row: RecordData & { id: string },
	): Promise<boolean> => {
		// A record that was read in this run exists, whatever a list says.
		if (
			ctx.canDeleteRecords === false ||
			isStored(stream, row.id) ||
			!isSelected(stream, row)
		) {
			return false;
		}
		const deletion = { ...row };
		deletionRows.add(deletion);
		await ctx.emitRecord(stream, deletion);
		return true;
	};

	return {
		emitRecord: async (stream, data) => {
			await ctx.emitRecord(stream, data);
			if (isSelected(stream, data) && ctx.validateRecord(stream, data).ok) {
				noteStored(stream, String(data.id));
			}
		},
		markedBySource: async (stream, record, { field, row, value }) =>
			Object.hasOwn(row, field) &&
			row[field] === value &&
			(await send(stream, record)),
		noteUnchanged: noteStored,
		replaced: async (stream, old, newId) =>
			isStored(stream, newId) && (await send(stream, old)),
		settleList: async (stream, position, read) => {
			const lists = readLists(position);
			const range = ctx.requested.get(stream);
			const refuse = (held: HeldReason): ListOutcome => ({
				deleted: [],
				held,
				heldCount: 0,
				position: lists,
			});
			if (ctx.canDeleteRecords === false) {
				return refuse("host_takes_no_deletions");
			}
			if (read.owner === null || read.owner === "") {
				return refuse("account_unknown");
			}
			// Asked for some ids only: the others were not stored in this run.
			if (range?.resources?.length) return refuse("narrowed");

			const { decision, gone, list, missing } = await compare(
				lists[read.owner],
				read,
				range?.time_range ?? {},
			);
			// Two accounts can have the same record, such as a video they both like.
			// It leaves this list and stays stored for the other one.
			const elsewhere = new Set(
				Object.entries(lists).flatMap(([owner, { ids }]) =>
					owner === read.owner ? [] : ids,
				),
			);
			const deleted: string[] = [];
			const unsent = new Set<string>();
			for (const id of gone) {
				if (elsewhere.has(id)) continue;
				if (await send(stream, { ...read.fieldsOf?.(id), id })) {
					deleted.push(id);
				} else {
					unsent.add(id);
				}
			}
			const left = new Set(gone.filter((id) => !unsent.has(id)));
			list.ids = list.ids.filter((id) => !left.has(id));
			lists[read.owner] = list;
			return {
				deleted,
				held: decision ?? (unsent.size > 0 ? "not_sent" : null),
				heldCount: missing.length - left.size,
				position: lists,
			};
		},
	};
}

interface Comparison {
	decision: HeldReason | null;
	gone: readonly string[];
	list: SavedList;
	missing: readonly string[];
}

/** What a read says about the saved list. It sends nothing. */
async function compare(
	saved: SavedList | undefined,
	read: ListRead,
	range: { since?: string; until?: string },
): Promise<Comparison> {
	const dates = {
		...(range.since === undefined ? {} : { since: range.since }),
		...(range.until === undefined ? {} : { until: range.until }),
	};
	if (saved === undefined) {
		const list = { ids: [...read.listed].sort(), ...dates };
		return { decision: null, gone: [], list, missing: [] };
	}
	const judged = saved.ids.filter((id) => read.covers?.(id) ?? true);
	const missing = judged.filter((id) => !read.listed.has(id));
	const ids = [...new Set([...saved.ids, ...read.listed])].sort();
	const hold = (decision: HeldReason): Comparison => ({
		decision: missing.length > 0 ? decision : null,
		gone: [],
		list: { ...saved, ids },
		missing,
	});

	const oneAnswer = read.end === "one_answer";
	const proof =
		read.end !== "one_answer" && read.end.kind === "proven"
			? PROOFS[read.end.proof]
			: null;
	if (!(oneAnswer || proof?.readWhole)) return hold("not_read_whole");
	if (read.unreadable > 0) return hold("rows_unreadable");
	// Ids from outside the new dates are missing because nobody asked for them,
	// and an id does not say its date. So the narrower request starts its own
	// list. Without this, a start date that stays set would hold every deletion.
	if (read.covers === undefined && isNarrower(range, saved)) {
		return {
			decision: missing.length > 0 ? "narrowed" : null,
			gone: [],
			list: { ids: [...read.listed].sort(), ...dates },
			missing,
		};
	}

	const missedBefore = new Set(saved.missed);
	let gone: readonly string[] = missing;
	if (missing.length > 0) {
		if (read.confirmGone) {
			const confirmed = await read.confirmGone(missing);
			gone = missing.filter((id) => confirmed.has(id));
		} else if (read.listed.size === 0 && !proof?.saysEmpty) {
			return hold("empty_without_empty_state");
		} else if (
			missing.length > SUDDEN_DROP &&
			missing.length * 2 > judged.length
		) {
			return hold("sudden_drop");
		} else if (oneAnswer) {
			// Two equal reads prove no end. They rule out one short answer.
			gone = missing.filter((id) => missedBefore.has(id));
		}
	}
	const settled = new Set([...judged, ...read.listed]);
	const goneIds = new Set(gone);
	const kept = missing.filter((id) => !goneIds.has(id));
	const missed = [
		...kept,
		...[...missedBefore].filter((id) => !settled.has(id)),
	].sort();
	return {
		decision: kept.length > 0 ? "not_confirmed" : null,
		gone,
		list: { ids, ...(missed.length > 0 ? { missed } : {}), ...dates },
		missing,
	};
}

/** Whether `now` leaves out dates that `before` asked for. */
function isNarrower(
	now: { since?: string; until?: string },
	before: { since?: string; until?: string },
): boolean {
	const time = (value: string | undefined, open: number): number =>
		value === undefined ? open : Date.parse(value);
	// Written so that a date that cannot be read counts as narrower.
	return !(
		time(now.since, Number.NEGATIVE_INFINITY) <=
			time(before.since, Number.NEGATIVE_INFINITY) &&
		time(now.until, Number.POSITIVE_INFINITY) >=
			time(before.until, Number.POSITIVE_INFINITY)
	);
}

/** Reads a saved position. One from before this module has no usable list. */
function readLists(position: unknown): SavedLists {
	const lists: SavedLists = Object.create(null);
	if (typeof position !== "object" || position === null) return lists;
	for (const [owner, value] of Object.entries(position)) {
		const list = (value ?? {}) as Record<string, unknown>;
		if (!Array.isArray(list.ids)) continue;
		lists[owner] = {
			ids: strings(list.ids),
			...(Array.isArray(list.missed) ? { missed: strings(list.missed) } : {}),
			...(typeof list.since === "string" ? { since: list.since } : {}),
			...(typeof list.until === "string" ? { until: list.until } : {}),
		};
	}
	return lists;
}

function strings(values: readonly unknown[]): string[] {
	return values.filter((value): value is string => typeof value === "string");
}
