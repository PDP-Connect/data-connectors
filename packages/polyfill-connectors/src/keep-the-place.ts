// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The saved place of one list, and what a sync says about it at its end.
 *
 * A connector says what it saw and how each part ended. `close` then sends the
 * deletions, the place, the counts and the reason, as `place-table.ts` decides.
 * So one entry that cannot be read, one slow-down or a changed start date does
 * not make the next sync begin again.
 *
 * For each entry that a page listed: `take`, `remove` or `pass`. After the page:
 * `page(n)`, with the number that the source listed. At the end of a part:
 * `done`. Once, after all parts: `close`. A sync that throws saves nothing.
 *
 * The app stores places only at the end of a sync, so there is no call to save
 * in between.
 */

import {
	type RecordData,
	resourceSet,
	type StreamScope,
} from "@pdpp/connector-protocol";
import {
	buildFullScanCoverageMessage,
	type CollectContext,
} from "./connector-runtime.ts";
import { recordFingerprint } from "./fingerprint-cursor.ts";
import {
	decidePlace,
	type Limits,
	needsFullRead,
	type PartEnd,
	type PartResult,
	placeMessages,
	type SavedPart,
	type Say,
} from "./place-table.ts";
import { type ConsentTimeField, isOutsideTimeRange } from "./time-range.ts";

/**
 * How many ids of missing entries one part notes. Above it only their number is
 * kept. It never stops the place.
 */
export const OWED_MAX = 500;
/** So many entries in one sync, and none of them readable: the source changed. */
export const UNREADABLE_MIN = 10;

export type PlaceContext = Pick<
	CollectContext,
	"emit" | "emitRecord" | "isRecordSelected" | "requested"
> & {
	readonly collectionMode?: CollectContext["collectionMode"] | undefined;
	readonly state?: Record<string, unknown> | undefined;
};

export interface PlaceOptions {
	/** The reason of a pause. The phone keeps a place only beside such a one. */
	readonly deferredReason: `${string}_deferred`;
	/** What the entries are called: "Google contact" and "Google contacts". */
	readonly names: { readonly one: string; readonly many: string };
	readonly stream: string;
	/**
	 * Sends the connector's own notice when entries came and none was readable.
	 * The place waits then, for a connector that can read them.
	 */
	readonly unreadable: (message: string) => Promise<void>;
	/** The field that the person's dates are about, as in the manifest. */
	readonly timeField?: ConsentTimeField;
	readonly validate: (
		stream: string,
		record: RecordData,
	) => { readonly ok: boolean };
}

/** Why a part ended before its end. */
export interface Why {
	/** For the person, when the sync got somewhere. */
	readonly message: string;
	/** Sent instead when it got nowhere: the notice, or the failed list. */
	readonly notice: () => Promise<void>;
}

type At = Record<string, unknown>;

interface PartDone {
	/** Where the next sync goes on: the connector's own fields. */
	readonly at: object;
	/** See `PartResult.fresh`. */
	readonly fresh: boolean;
	/** The source was asked for less because of the person's limits. */
	readonly leftOut?: boolean;
	/** The place is further than before. A new token alone is not. */
	readonly moved: boolean;
	/**
	 * This sync read the whole list by itself, and sent or knows every entry. A
	 * host may then replace what it has.
	 */
	readonly wholeList?: boolean;
}
export type Done = PartDone &
	(
		| { readonly end: "whole"; readonly why?: undefined }
		| { readonly end: Exclude<PartEnd, "whole">; readonly why: Why }
	);

/** What the function itself keeps beside the connector's fields. */
interface Noted {
	limits: Limits | null;
	/** Missing entries above `OWED_MAX`. */
	more?: number;
	/** The ids of entries that were seen and could not be stored. */
	owed?: string[];
	reading?: true;
	/** The read under way was begun by a full refresh. */
	refresh?: true;
	/**
	 * Deletions outside the limits. They go out when the limits allow it. Only
	 * the last `OWED_MAX`: an older one stays in the app.
	 */
	removed?: RecordData[];
}

const objectOf = (value: unknown): At =>
	typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as At)
		: {};
/**
 * The runtime drops an entry without an id and says nothing, so it is missing.
 * What it holds stands for the id, or each sync would count it once more.
 */
const hasId = ({ id }: RecordData): boolean =>
	id !== null && id !== undefined && id !== "";
const idOf = (record: RecordData): string =>
	hasId(record) ? String(record.id) : `no id ${recordFingerprint(record)}`;
const textsOf = (value: unknown): string[] =>
	Array.isArray(value)
		? value.filter((id): id is string => typeof id === "string")
		: [];
const numberOf = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) ? value : null;

function readNoted(value: unknown): Noted {
	const { limits, more, owed, reading, refresh, removed } = objectOf(value);
	const { items, since, until } = objectOf(limits);
	const known = items === null || Array.isArray(items);
	return {
		limits: known
			? {
					items: items === null ? null : textsOf(items),
					since: numberOf(since),
					until: numberOf(until),
				}
			: null,
		more: numberOf(more) ?? 0,
		owed: textsOf(owed),
		...(reading === true ? { reading } : {}),
		...(refresh === true ? { refresh } : {}),
		removed: Array.isArray(removed)
			? removed.filter((one): one is RecordData => "id" in objectOf(one))
			: [],
	};
}

/** The person's limits. The runtime refuses a request whose bounds are no dates. */
function limitsOf(scope: StreamScope | undefined): Limits {
	const { since, until } = scope?.time_range ?? {};
	const items = resourceSet(scope);
	return {
		items: items === null ? null : [...items].sort(),
		since: since === undefined ? null : Date.parse(since),
		until: until === undefined ? null : Date.parse(until),
	};
}

/** The lists whose place was opened and not closed. The shared test wants none. */
export const unclosedPlaces = new Set<string>();

export class PlacePart {
	/** The connector's own fields as the last sync saved them, or undefined. */
	readonly at: At | undefined;
	/** The whole list must be read for the limits of now. */
	readonly needsFullRead: boolean;
	/** @internal */
	readonly saved: SavedPart | undefined;
	/** @internal */
	readonly before: Noted;
	/** @internal The entries that this sync sent or knows. */
	readonly present = new Set<string>();
	/** @internal */
	readonly held = new Map<string, RecordData>();
	private result: Done | undefined;
	private readonly noted = new Set<string>();
	private readonly settled = new Set<string>();
	private readonly sent = new Set<string>();
	private readonly outside = new Map<string, RecordData>();
	private readonly asked: Limits;
	private readonly ctx: PlaceContext;
	private readonly options: PlaceOptions;
	private readonly refresh: boolean;
	/**
	 * Known entries are sent again too: in a full refresh, and in a full read for
	 * other limits. Earlier versions noted as sent what the limits had left out,
	 * so there the connector's memory is not proof that the app has it.
	 * Not in a first read: nothing was noted before it.
	 */
	private readonly again: boolean;
	private leftOut: boolean;
	private adds = true;
	/** Entries since the last `page`, and in the whole sync. */
	private handled = 0;
	private listed = 0;

	constructor(ctx: PlaceContext, options: PlaceOptions, saved: unknown) {
		this.ctx = ctx;
		this.options = options;
		this.asked = limitsOf(ctx.requested.get(options.stream));
		this.refresh = ctx.collectionMode === "full_refresh";
		const { place, ...at } = objectOf(saved);
		this.before = readNoted(place);
		if (Object.keys(at).length > 0) {
			this.at = at;
			this.saved = savedPartOf(at, this.before, this.refresh);
		}
		this.needsFullRead = needsFullRead(this.saved, this.asked);
		this.again =
			this.refresh ||
			(this.saved !== undefined && this.needsFullRead) ||
			this.before.refresh === true;
		// Dates that nobody here can check may leave something out unseen.
		this.leftOut =
			ctx.requested.get(options.stream)?.time_range !== undefined &&
			!(options.timeField || ctx.isRecordSelected);
		for (const record of this.before.removed ?? [])
			(this.fits(record) ? this.held : this.outside).set(
				String(record.id),
				record,
			);
	}

	/**
	 * An entry with its data. `isNew` is asked last, only for one that is wanted
	 * and can be stored: a connector that notes there what it sent must not note
	 * one that was refused, or it would never come again.
	 */
	async take(
		record: RecordData,
		isNew: (record: RecordData) => boolean = () => true,
	): Promise<"known" | "left out" | "owed" | "sent"> {
		this.open();
		const id = idOf(record);
		this.handled += 1;
		if (!this.fits(record)) {
			this.leftOut = true;
			this.settle(id);
			return "left out";
		}
		const { stream, validate } = this.options;
		if (!(hasId(record) && validate(stream, record).ok)) {
			this.owe(id);
			return "owed";
		}
		this.settle(id);
		this.present.add(id);
		if (!isNew(record) && (!this.again || this.sent.has(id))) return "known";
		this.sent.add(id);
		await this.ctx.emitRecord(stream, record);
		return "sent";
	}

	/**
	 * An entry that the source deleted, and that this connector had sent. It is
	 * held until `close`, so that it never goes out without the new place.
	 */
	remove(record: RecordData): void {
		this.open();
		const id = idOf(record);
		this.handled += 1;
		if (!hasId(record)) {
			this.owe(id);
			return;
		}
		this.settle(id);
		this.present.delete(id);
		if (this.fits(record)) this.held.set(id, record);
		else {
			this.leftOut = true;
			this.outside.set(id, record);
		}
	}

	/** An entry that is not sent: `known` has nothing to store. */
	pass(id: string, what: "known" | "unreadable"): void {
		this.open();
		this.handled += 1;
		if (what === "known") {
			this.settle(id);
			this.present.add(id);
		} else this.owe(id);
	}

	/** The source listed `n` entries since the last call. All must be handled. */
	page(n: number): void {
		this.open();
		if (n !== this.handled) this.adds = false;
		this.handled = 0;
		this.listed += n;
	}

	done(result: Done): void {
		this.open();
		const { stream } = this.options;
		if (result.end === "whole" && this.handled > 0)
			throw new Error(
				`${stream}: ${this.handled} entries after the last page()`,
			);
		if (result.end === "whole" && this.needsFullRead && !result.fresh)
			throw new Error(`${stream}: a full read was due`);
		this.result = result;
	}

	/** @internal */
	get why(): Why | undefined {
		return this.result?.why;
	}

	/** @internal */
	get wholeList(): boolean {
		return (
			this.result?.wholeList === true && !this.leftOut && !this.result.leftOut
		);
	}

	/** @internal */
	resultFor(id: string): PartResult {
		if (!this.result)
			throw new Error(`${this.options.stream}: close() before done()`);
		const { at, end, fresh, leftOut, moved } = this.result;
		const unreadable = this.listed >= UNREADABLE_MIN && this.settled.size === 0;
		return {
			addsUp: this.adds && !unreadable,
			asked: this.asked,
			end,
			fresh,
			heldDeletions: this.held.size,
			id,
			leftOut: this.leftOut || (leftOut ?? false),
			moved,
			reached: at,
		};
	}

	/** @internal The missing entries: after a full read only those it met. */
	owed(): { ids: string[]; more: number } {
		const fresh = this.result?.fresh ?? false;
		const old = fresh
			? []
			: (this.before.owed ?? []).filter((id) => !this.settled.has(id));
		const ids = [...new Set([...old, ...this.noted])];
		return {
			ids: ids.slice(0, OWED_MAX),
			more:
				(fresh ? 0 : (this.before.more ?? 0)) +
				Math.max(0, ids.length - OWED_MAX),
		};
	}

	/** @internal What goes beside the connector's fields when the place is new. */
	notedAfter({ limits, reading }: SavedPart): Noted {
		const { ids, more } = this.owed();
		return {
			limits,
			...(reading ? { reading } : {}),
			...(reading && this.again ? { refresh: true } : {}),
			...(ids.length > 0 ? { owed: ids } : {}),
			...(more > 0 ? { more } : {}),
			...(this.outside.size > 0
				? { removed: [...this.outside.values()].slice(-OWED_MAX) }
				: {}),
		};
	}

	/**
	 * Whether the person asked for this entry. The dates are checked here first:
	 * once the runtime was asked about an entry on or after the end date, it
	 * stores no place of this sync.
	 */
	private fits(record: RecordData): boolean {
		const { stream, timeField } = this.options;
		const range = this.ctx.requested.get(stream)?.time_range;
		if (
			range &&
			timeField &&
			isOutsideTimeRange(range, record[timeField.field], timeField.format)
		)
			return false;
		// Nobody can say whether it was chosen.
		if (!hasId(record)) return true;
		const { items } = this.asked;
		if (items !== null && !items.includes(String(record.id))) return false;
		return this.ctx.isRecordSelected?.(stream, record) ?? true;
	}

	private settle(id: string): void {
		this.settled.add(id);
		this.noted.delete(id);
		// It is there again, so an earlier deletion is out of date.
		this.held.delete(id);
		this.outside.delete(id);
	}

	private owe(id: string): void {
		this.noted.add(id);
		this.settled.delete(id);
		this.present.delete(id);
		this.held.delete(id);
		this.outside.delete(id);
	}

	private open(): void {
		if (this.result)
			throw new Error(`${this.options.stream}: a call after done()`);
	}
}

/**
 * A full refresh reads everything again. The old fields stay readable, because
 * only they lead to what was deleted since. A read that a refresh began goes
 * on, or a person who always refreshes would never see its end.
 */
function savedPartOf(at: At, noted: Noted, refresh: boolean): SavedPart {
	const goesOn = !refresh || (noted.reading && noted.refresh);
	return {
		at,
		limits: goesOn ? noted.limits : null,
		reading: Boolean(goesOn && noted.reading),
	};
}

/** Opens the saved place of a list. See the top of this file for the calls. */
export function openPlace(ctx: PlaceContext, options: PlaceOptions) {
	const { deferredReason, names, stream } = options;
	let closed = false;
	const given = objectOf(ctx.state?.[stream]);
	const refresh = ctx.collectionMode === "full_refresh";
	const parts = new Map<string, PlacePart>();
	unclosedPlaces.add(stream);

	const cursorOf = (at: unknown, noted: Noted): At => ({
		...objectOf(at),
		place: noted,
	});

	return {
		/**
		 * A calendar, an account, a year. A list without parts has one, "". Open
		 * each part that the person asks for, also when it has nothing new: what is
		 * missing in it counts only then.
		 */
		part(id = ""): PlacePart {
			if (parts.has(id)) throw new Error(`${stream}: part ${id} opened twice`);
			if (parts.size > 0 && (id === "") !== parts.has(""))
				throw new Error(`${stream}: a list with and without parts`);
			const part = new PlacePart(ctx, options, id === "" ? given : given[id]);
			parts.set(id, part);
			return part;
		},

		/** Once, after all parts. */
		async close(): Promise<Say> {
			if (closed || parts.size === 0)
				throw new Error(`${stream}: close() twice, or without a part`);
			const whole = parts.has("");
			const notes: Record<string, Noted> = {};
			const saved: Record<string, SavedPart> = {};
			for (const [id, value] of Object.entries(whole ? { "": given } : given)) {
				const { place, ...at } = objectOf(value);
				if (Object.keys(at).length === 0) continue;
				const noted = readNoted(place);
				notes[id] = noted;
				saved[id] = savedPartOf(at, noted, refresh);
			}

			const results = [...parts].map(([id, part]) => part.resultFor(id));
			closed = true;
			unclosedPlaces.delete(stream);
			let missing = 0;
			let read = 0;
			// Only of the opened parts: nobody asks for a calendar that is not chosen.
			// What it misses stays noted, and counts again when it is opened again.
			for (const part of parts.values()) {
				const { ids, more } = part.owed();
				missing += ids.length + more;
				read += part.present.size;
			}
			const lists = [{ owed: missing, read, stream }];
			const decision = decidePlace({
				lists,
				parts: results,
				phone: ctx.collectionMode === undefined,
				saved,
			});

			const worst = results.find(({ id }) => id === decision.because);
			const why =
				(worst?.addsUp === false && worst.end !== "stopped"
					? undefined
					: parts.get(decision.because ?? "")?.why) ??
				ownWhy(options, worst?.addsUp !== false);
			if (decision.say === "notice") {
				await why.notice();
				return decision.say;
			}

			for (const id of decision.releaseDeletionsOf)
				for (const record of parts.get(id)?.held.values() ?? [])
					await ctx.emitRecord(stream, record);
			const cursor: Record<string, At> = {};
			for (const [id, part] of Object.entries(decision.place ?? {})) {
				const opened = part === saved[id] ? undefined : parts.get(id);
				cursor[id] = cursorOf(
					part.at,
					opened ? opened.notedAfter(part) : notedBefore(notes[id], part),
				);
			}
			const owedWords =
				missing === 0
					? []
					: [
							missing === 1
								? `1 ${names.one} could not be read and was not copied. A later sync tries it again.`
								: `${missing} ${names.many} could not be read and were not copied. A later sync tries them again.`,
						];
			const messages = placeMessages(
				decision,
				lists,
				whole ? cursor[""] : cursor,
				{
					message: [
						...(decision.because === null ? [] : [why.message]),
						...owedWords,
					].join(" "),
					reason: deferredReason,
				},
			);
			const claimsWholeList =
				decision.say === "nothing" &&
				// A host may replace what it has, also the rows of a part not opened.
				Object.keys(saved).every((id) => parts.has(id)) &&
				[...parts.values()].every((part) => part.wholeList);
			for (const message of messages)
				await ctx.emit(
					message.type === "DETAIL_COVERAGE" && claimsWholeList
						? buildFullScanCoverageMessage(stream, read)
						: message,
				);
			return decision.say;
		},
	};
}

/** What is noted for a part that keeps its place. */
function notedBefore(noted: Noted | undefined, part: SavedPart): Noted {
	const { more, owed, refresh, removed } = noted ?? { limits: null };
	return {
		limits: part.limits,
		...(part.reading ? { reading: true } : {}),
		...(part.reading && refresh ? { refresh } : {}),
		...(owed?.length ? { owed } : {}),
		...(more ? { more } : {}),
		...(removed?.length ? { removed } : {}),
	};
}

/**
 * The reasons that the function itself finds. Either a read that began under
 * narrower limits ended, and the rest follows. Or the entries do not add up:
 * not a few bad ones, but a source that changed its form.
 */
function ownWhy({ names, unreadable }: PlaceOptions, addsUp: boolean): Why {
	const message = addsUp
		? `The next sync reads the rest of your ${names.many}.`
		: `Your ${names.many} came in a form that could not be read, so the next sync reads them again.`;
	return { message, notice: () => unreadable(message) };
}
