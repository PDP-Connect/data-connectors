// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The way to delete a record that was stored in an earlier run.
 *
 * "It is not in the answer" does not mean "it was deleted": the answer can be
 * short, renamed, empty, cut off, or from another account. So a connector does
 * not subtract lists and has no call that deletes an id. It hands over what it
 * read, and this module decides, sends the deletions and says what it held.
 * An id goes only after seven days and three saved runs without it, unless the
 * source itself says that the record is gone.
 *
 *     runConnector({ isTombstone: isRecordDeletion, ... })
 *
 *     const deletions = openDeletions({ ...ctx, validateRecord });
 *     await deletions.emitRecord("likes", record);     // every listed row
 *     const { position, held } = await deletions.settleList(
 *       "likes", savedPosition, { owner, listed, unreadable, mayOmit, end });
 *
 * `isRecordDeletion` is true only for rows made here, so a row that a
 * connector marks itself is never sent as a deletion.
 *
 * Send the records of a stream first, then its deletions, then its STATE. Send
 * every listed row in every run, also an unchanged one. A run can stop after a
 * deletion and before its STATE. If the item is then added again, a connector
 * that skips it as unchanged never brings the record back.
 */

import { resourceSet } from "@pdpp/connector-protocol";
import type {
	CollectContext,
	RecordData,
	ValidateRecord,
} from "./connector-runtime.ts";
import type { ListEnd } from "./list-end.ts";

/** How long, and in how many saved runs, an id must be missing before it goes. */
const WAIT_MS = 7 * 86_400_000;
const MISSED_RUNS = 3;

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
	 * Asks the source about each of these ids, and returns those that it says
	 * are gone. The others are kept. Only for a real lookup per id. One of the
	 * ids is always a record that this run has just read. If that one comes back
	 * as gone, the answer is not about single ids, and nothing is deleted.
	 */
	confirmGone?: (
		ids: readonly string[],
	) => ReadonlySet<string> | Promise<ReadonlySet<string>>;
	/** How the list ended. Only a proven end can show that an id is missing. */
	end: ListEnd;
	/**
	 * The ids of all rows the source listed. Pass each row to `emitRecord` too:
	 * one that was not handed over was lost on the way, and then nothing is
	 * deleted.
	 */
	listed: ReadonlySet<string>;
	/**
	 * Whether the source can leave out rows that still exist, for example by
	 * age, by a limit, or because they are hidden or filtered. Then a missing
	 * row says nothing, also in a list with a proven end, and all are kept.
	 */
	mayOmit: boolean;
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
	/** `confirmGone` did not say that they are gone. */
	| "not_confirmed"
	| "not_read_whole"
	/** The request has dates or ids, so a listed row can be outside it. */
	| "request_is_limited"
	/** Or a row was listed and is not stored. */
	| "rows_unreadable"
	/** The phone, or a connector without `isTombstone: isRecordDeletion`. */
	| "runtime_takes_no_deletions"
	| "source_may_omit"
	/** Not missing for seven days and three saved runs yet. */
	| "waiting";

export interface ListOutcome {
	deleted: readonly string[];
	held: HeldReason | null;
	/** How many saved ids this read did not show and were kept. */
	heldCount: number;
	/** To save in the stream's STATE. It has one list per owner. */
	position: SavedLists;
}

interface SavedList {
	/** The ids of this list that are stored. */
	ids: string[];
	/** Those of them that are missing, and the first runs that missed them. */
	missed?: Record<string, readonly string[]>;
}

export type SavedLists = Record<string, SavedList>;

/** A record as the source sent it, and the field in which it says "deleted". */
export interface SourceMark {
	field: string;
	row: Readonly<Record<string, unknown>>;
	value: string | true;
}

export interface Deletions {
	/** Sends a record, and remembers whether it is stored now. */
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
	/**
	 * Deletes `old`, now stored under `newId`. Call it after the new record: if
	 * that one is not stored, because it was rejected or is outside the request,
	 * `old` is the only copy and stays. `storedBefore` has the ids that the
	 * connector's position says are stored, for a new record that this run did
	 * not read. Returns whether a deletion was sent.
	 */
	replaced(
		stream: string,
		old: RecordData & { id: string },
		newId: string,
		storedBefore?: Pick<ReadonlySet<string>, "has">,
	): Promise<boolean>;
	/** Compares a list with the saved one and deletes what is certainly gone. */
	settleList(
		stream: string,
		position: unknown,
		read: ListRead,
	): Promise<ListOutcome>;
}

const deletionRows = new WeakSet<object>();
/** The rows of `deletionRows` that a runtime asked about. */
const recognized = new WeakSet<object>();

/** The connector's `isTombstone`. */
export function isRecordDeletion(_stream: string, data: RecordData): boolean {
	if (!deletionRows.has(data)) return false;
	recognized.add(data);
	return true;
}

type Fate = "stored" | "deleted";

export function openDeletions(
	ctx: Pick<
		CollectContext,
		"emitRecord" | "emittedAt" | "isRecordSelected" | "requested"
	> & {
		validateRecord: ValidateRecord;
	},
): Deletions {
	/** What this run did with a row. One that it did not store has none. */
	const fates = new Map<string, Map<string, Fate>>();
	const fate = (stream: string, id: string): Fate | undefined =>
		fates.get(stream)?.get(id);
	const setFate = (stream: string, id: string, value: Fate): void => {
		const ids = fates.get(stream) ?? new Map<string, Fate>();
		fates.set(stream, ids.set(id, value));
	};
	const isStored = (stream: string, id: string): boolean =>
		fate(stream, id) === "stored";
	/** Streams with a record that the schema rejected. */
	const rejected = new Set<string>();
	const isSelected = (stream: string, data: RecordData): boolean =>
		ctx.isRecordSelected?.(stream, data) ?? true;

	const send = async (
		stream: string,
		row: RecordData & { id: string },
	): Promise<boolean> => {
		const deletion = { ...row };
		deletionRows.add(deletion);
		// A runtime that takes deletions asks `isRecordDeletion` about every row
		// it selects. One that did not ask would store this row as a record.
		if (!(isSelected(stream, deletion) && recognized.has(deletion))) {
			return false;
		}
		await ctx.emitRecord(stream, deletion);
		setFate(stream, row.id, "deleted");
		return true;
	};

	return {
		emitRecord: async (stream, data) => {
			await ctx.emitRecord(stream, data);
			const id = String(data.id);
			if (!ctx.validateRecord(stream, data).ok) rejected.add(stream);
			else if (isSelected(stream, data)) setFate(stream, id, "stored");
		},
		markedBySource: async (stream, record, { field, row, value }) =>
			Object.hasOwn(row, field) &&
			row[field] === value &&
			(await send(stream, record)),
		replaced: async (stream, old, newId, storedBefore) =>
			old.id !== newId &&
			// A record that was read in this run exists, whatever replaced it.
			!isStored(stream, old.id) &&
			(isStored(stream, newId) ||
				(fate(stream, newId) !== "deleted" &&
					storedBefore?.has(newId) === true)) &&
			(await send(stream, old)),
		settleList: async (stream, position, read) => {
			const lists = readLists(position);
			if (read.owner === null || read.owner === "") {
				return {
					deleted: [],
					held: "account_unknown",
					heldCount: 0,
					position: lists,
				};
			}
			const saved = lists[read.owner] ?? { ids: [] };
			const isSeen = (id: string): boolean =>
				read.listed.has(id) || isStored(stream, id);
			const known = new Set(
				saved.ids.filter((id) => fate(stream, id) !== "deleted"),
			);
			const missed = new Map(
				Object.entries(saved.missed ?? {}).filter(
					([id]) => known.has(id) && !isSeen(id),
				),
			);
			const missing = [...known].filter((id) => !isSeen(id));
			const stored = [...read.listed].filter((id) => isStored(stream, id));
			// A missing record can be one of these under a new id.
			const isRowLost =
				rejected.has(stream) ||
				[...read.listed].some((id) => fate(stream, id) === undefined);

			// A listed row outside the request is not stored. It can be a missing
			// record under a new id, such as one that has another date now.
			const scope = ctx.requested.get(stream);
			const isLimited =
				scope?.time_range !== undefined || resourceSet(scope) !== null;

			let gone: readonly string[] = [];
			let held: HeldReason | null = null;
			if (missing.length > 0) {
				held = isLimited ? "request_is_limited" : doubtAbout(read);
				if (isRowLost) held ??= "rows_unreadable";
				if (held === null) {
					const [witness] = stored;
					const lookUp = witness === undefined ? undefined : read.confirmGone;
					gone =
						lookUp && witness !== undefined
							? await confirm(lookUp, missing, witness, missed)
							: settle(missing, missed, ctx.emittedAt);
					if (gone.length < missing.length) {
						held = lookUp ? "not_confirmed" : "waiting";
					}
				}
			}

			// Two accounts can have the same record, such as a video they both like.
			// It leaves this list and stays stored for the other one.
			const elsewhere = new Set(
				Object.entries(lists).flatMap(([owner, { ids }]) =>
					owner === read.owner || gone.length === 0 ? [] : ids,
				),
			);
			const deleted: string[] = [];
			let left = 0;
			for (const id of gone) {
				if (!elsewhere.has(id)) {
					if (!(await send(stream, { id }))) {
						held = "runtime_takes_no_deletions";
						continue;
					}
					deleted.push(id);
				}
				known.delete(id);
				missed.delete(id);
				left += 1;
			}
			lists[read.owner] = {
				// Only stored ids. A listed row that was rejected, or is outside the
				// request, is not a record that can go missing.
				ids: [...new Set([...known, ...stored])].sort(),
				...(missed.size > 0 ? { missed: Object.fromEntries(missed) } : {}),
			};
			return {
				deleted,
				held,
				heldCount: missing.length - left,
				position: lists,
			};
		},
	};
}

/**
 * The missing ids that the source says are gone, asked one by one. `witness` is
 * a record that this run has just read, so an answer that calls it gone is not
 * about single ids. A clear answer about an id ends the doubt about it.
 */
async function confirm(
	confirmGone: NonNullable<ListRead["confirmGone"]>,
	missing: readonly string[],
	witness: string,
	missed: Map<string, readonly string[]>,
): Promise<readonly string[]> {
	let answer: ReadonlySet<string>;
	try {
		answer = await confirmGone([...missing, witness]);
	} catch {
		// No answer is not "gone". The records stay, and a later sync asks again.
		return [];
	}
	if (answer.has(witness)) return [];
	for (const id of missing) missed.delete(id);
	return missing.filter((id) => answer.has(id));
}

/**
 * The ids that whole reads have missed for long enough. Every other one is
 * noted with this run's date. The dates count the runs, because one wrong
 * clock can make seven days pass at once.
 */
function settle(
	missing: readonly string[],
	missed: Map<string, readonly string[]>,
	now: string,
): readonly string[] {
	return missing.filter((id) => {
		const dates = missed.get(id) ?? [];
		if (dates.includes(now)) return false;
		if (dates.length < MISSED_RUNS) {
			missed.set(id, [...dates, now]);
			return false;
		}
		return Date.parse(now) - Date.parse(String(dates[0])) >= WAIT_MS;
	});
}

/** Why this read cannot say that an id is gone, or null when it can. */
function doubtAbout(read: ListRead): HeldReason | null {
	// Compared with the safe value, so a missing answer holds as well.
	if (read.mayOmit !== false) return "source_may_omit";
	const proof = read.end.kind === "proven" ? PROOFS[read.end.proof] : null;
	if (!proof?.readWhole || (read.listed.size === 0 && !proof.saysEmpty)) {
		return "not_read_whole";
	}
	return read.unreadable === 0 ? null : "rows_unreadable";
}

/**
 * Whether these can be the dates of runs, one after another. A damaged list
 * would delete at once, or never, so the wait starts again without it.
 */
function areRunDates(dates: unknown): dates is string[] {
	if (!Array.isArray(dates)) return false;
	let before = Number.NEGATIVE_INFINITY;
	return dates.every((date) => {
		if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(date)) {
			return false;
		}
		const time = Date.parse(date);
		const isLater = time > before;
		before = time;
		return isLater;
	});
}

/** Reads a saved position. One from before this module has no usable list. */
function readLists(position: unknown): SavedLists {
	const lists: SavedLists = Object.create(null);
	if (typeof position !== "object" || position === null) return lists;
	for (const [owner, value] of Object.entries(position)) {
		const { ids, missed } = (value ?? {}) as Record<string, unknown>;
		if (!Array.isArray(ids)) continue;
		const dates = Object.entries(missed ?? {}).filter(
			(entry): entry is [string, string[]] => areRunDates(entry[1]),
		);
		lists[owner] = {
			ids: ids.filter((id): id is string => typeof id === "string"),
			...(dates.length > 0 ? { missed: Object.fromEntries(dates) } : {}),
		};
	}
	return lists;
}
