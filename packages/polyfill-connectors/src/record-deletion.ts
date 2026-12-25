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
 *       "likes", savedPosition, { owner, listed, unreadable, mayOmit, end });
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

/** How long a doubtful id must stay away before it is deleted. */
const WAIT_MS = 7 * 86_400_000;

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
	/** For a list read in parts, such as days: whether this read shows the id. */
	covers?: (id: string) => boolean;
	/**
	 * How the list ended. `one_answer` is a list that is never paged and has no
	 * total: there is no end to prove, and it can still be cut short. So every
	 * id that it lacks is doubtful.
	 */
	end: ListEnd | "one_answer";
	/**
	 * Fields that the runtime needs to place an id in the requested dates, so
	 * the consent time field. Without them, a request with dates deletes nothing.
	 * One with an end date never does.
	 */
	fieldsOf?: (id: string) => RecordData;
	/**
	 * The ids of all rows the source listed. Pass each of them to `emitRecord`
	 * or `noteUnchanged` too: one that was in neither was lost on the way, and
	 * then nothing is deleted.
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
	/** Or a row was listed and is not stored. */
	| "rows_unreadable"
	/** The phone, or a connector without `isTombstone: isRecordDeletion`. */
	| "runtime_takes_no_deletions"
	| "source_may_omit"
	/** Doubtful, and not away for seven days yet. */
	| "waiting";

export interface ListOutcome {
	deleted: readonly string[];
	held: HeldReason | null;
	heldCount: number;
	/** To save in the stream's STATE. It has one list per owner. */
	position: SavedLists;
}

interface SavedList {
	/** The ids of this list that are stored. */
	ids: string[];
	/** Those of them that are doubtful, and when they were first missed. */
	missed?: Record<string, string>;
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
	/** Remembers an id that was read again and not sent, being unchanged. */
	noteUnchanged(stream: string, id: string): void;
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

type Fate = "stored" | "deleted" | "outside_request";

export function openDeletions(
	ctx: Pick<
		CollectContext,
		"emitRecord" | "emittedAt" | "isRecordSelected" | "requested"
	> & {
		validateRecord: ValidateRecord;
	},
): Deletions {
	/** What this run did with a row. One that it could not store has none. */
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
			else setFate(stream, id, "outside_request");
		},
		markedBySource: async (stream, record, { field, row, value }) =>
			Object.hasOwn(row, field) &&
			row[field] === value &&
			(await send(stream, record)),
		noteUnchanged: (stream, id) => setFate(stream, id, "stored"),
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
			// The runtime takes a deletion only inside the request. So an id outside
			// it was not asked for, and that it is missing says nothing. With an end
			// date, asking the runtime about a later record already makes it withhold
			// every position of the run, so nothing is judged then.
			const hasEndDate =
				ctx.requested.get(stream)?.time_range?.until !== undefined;
			const missing = [...known].filter(
				(id) =>
					!hasEndDate &&
					!isSeen(id) &&
					(read.covers?.(id) ?? true) &&
					isSelected(stream, { ...read.fieldsOf?.(id), id }),
			);
			const present = [...known].filter(isSeen).length;
			const stored = [...read.listed].filter((id) => isStored(stream, id));
			// A missing record can be one of these under a new id.
			const isRowLost =
				rejected.has(stream) ||
				[...read.listed].some((id) => fate(stream, id) === undefined);

			let gone: readonly string[] = [];
			let held: HeldReason | null = null;
			if (missing.length > 0) {
				held = doubtAbout(read) ?? (isRowLost ? "rows_unreadable" : null);
				if (held === null) {
					const [witness] = stored;
					const lookUp = witness === undefined ? undefined : read.confirmGone;
					gone =
						lookUp && witness !== undefined
							? await confirm(lookUp, missing, witness, missed)
							: settle(read, missing, present, missed, ctx.emittedAt);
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
					if (!(await send(stream, { ...read.fieldsOf?.(id), id }))) {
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
				// request, is no copy that could stand in for another.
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
	missed: Map<string, string>,
): Promise<readonly string[]> {
	const answer = await confirmGone([...missing, witness]);
	if (answer.has(witness)) return [];
	for (const id of missing) missed.delete(id);
	return missing.filter((id) => answer.has(id));
}

/**
 * The missing ids that a whole read shows to be gone. In a sudden drop, and in
 * a list whose end cannot be proven, the newly missing ids are doubtful. They
 * are kept apart in `missed`, so they do not count in later checks, and are gone
 * when whole reads still lack them after seven days.
 */
function settle(
	read: ListRead,
	missing: readonly string[],
	present: number,
	missed: Map<string, string>,
	now: string,
): readonly string[] {
	const fresh = missing.filter((id) => !missed.has(id));
	const isDoubtful =
		read.end === "one_answer" ||
		(fresh.length > SUDDEN_DROP && fresh.length > present);
	if (isDoubtful) for (const id of fresh) missed.set(id, now);
	return missing.filter((id) => {
		const since = missed.get(id);
		return (
			since === undefined || Date.parse(now) - Date.parse(since) >= WAIT_MS
		);
	});
}

/** Why this read cannot say that an id is gone, or null when it can. */
function doubtAbout(read: ListRead): HeldReason | null {
	// Compared with the safe value, so a missing answer holds as well.
	if (read.mayOmit !== false) return "source_may_omit";
	const proof =
		read.end !== "one_answer" && read.end.kind === "proven"
			? PROOFS[read.end.proof]
			: null;
	const isWhole = read.end === "one_answer" || proof?.readWhole === true;
	if (!isWhole || (read.listed.size === 0 && !proof?.saysEmpty)) {
		return "not_read_whole";
	}
	return read.unreadable === 0 ? null : "rows_unreadable";
}

/** Reads a saved position. One from before this module has no usable list. */
function readLists(position: unknown): SavedLists {
	const lists: SavedLists = Object.create(null);
	if (typeof position !== "object" || position === null) return lists;
	for (const [owner, value] of Object.entries(position)) {
		const { ids, missed } = (value ?? {}) as Record<string, unknown>;
		if (!Array.isArray(ids)) continue;
		const dates = Object.entries(missed ?? {}).filter(
			(entry): entry is [string, string] => typeof entry[1] === "string",
		);
		lists[owner] = {
			ids: ids.filter((id): id is string => typeof id === "string"),
			...(dates.length > 0 ? { missed: Object.fromEntries(dates) } : {}),
		};
	}
	return lists;
}
