// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The days a source would not give, for a connector that reads a calendar in windows and saves
 * one position in it. A window that fails is written down here and the position moves on, so
 * nothing waits behind it. Later in the same run, and in the next ones, the owed days are asked
 * for again: a refused stretch in halves, until the refused days stand alone. A day refused on
 * three different days is given up, which the connector must say.
 */

const DAY_MS = 86_400_000;

/** On how many different days a source may refuse a day before the connector stops asking. */
export const OWED_TRIES = 3;
/** This many refusals with no answer between them is an outage, not a bad day. */
export const REFUSALS_IN_A_ROW = 6;
/** How many reads one run spends on owed days, so that they never take the place of new ones. */
export const OWED_READS_PER_RUN = 16;

/** Whole days, YYYY-MM-DD, both included. */
export interface DaySpan {
	from: string;
	to: string;
}

export interface Tries {
	/** The last of those days. */
	tried?: string;
	/** On how many different days this was asked for and not given. */
	tries?: number;
}

export interface OwedSpan extends DaySpan, Tries {
	/** The source did answer for these days: only records the connector cannot read are missing. */
	read?: true;
}

export const addDays = (day: string, n: number): string =>
	new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS)
		.toISOString()
		.slice(0, 10);

/** How many days a span holds. */
export const dayCount = ({ from, to }: DaySpan): number =>
	Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS) + 1;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (value: unknown): value is string =>
	typeof value === "string" &&
	DAY.test(value) &&
	!Number.isNaN(Date.parse(value)) &&
	addDays(value, 0) === value;

/** The tries a saved entry names; none when they do not read. */
export function readTries(value: Tries): Tries {
	const { tries, tried } = value;
	return Number.isSafeInteger(tries) && Number(tries) > 0 && isDay(tried)
		? { tries: Number(tries), tried }
		: {};
}

/** Counts one more try, at most one a day: an outage of some hours cannot use them up. */
export function countTry<T extends Tries>(entry: T, today: string): T {
	return entry.tried === today
		? entry
		: { ...entry, tries: (entry.tries ?? 0) + 1, tried: today };
}

export const isGivenUp = ({ tries = 0 }: Tries): boolean => tries >= OWED_TRIES;

/** The owed days a saved position names, without any that do not read. */
export function readOwed(value: unknown): OwedSpan[] {
	if (!Array.isArray(value)) {
		return [];
	}
	return value.flatMap((item: Partial<OwedSpan> | null) =>
		isDay(item?.from) && isDay(item.to) && item.from <= item.to
			? [
					{
						from: item.from,
						to: item.to,
						...readTries(item),
						...(item.read === true ? { read: true as const } : {}),
					},
				]
			: [],
	);
}

/** The parts of `span` that are in none of `holes`, oldest first. */
export function withoutDays(
	span: DaySpan,
	holes: readonly DaySpan[],
): DaySpan[] {
	const parts: DaySpan[] = [];
	let { from } = span;
	for (const hole of [...holes].sort((a, b) => (a.from < b.from ? -1 : 1))) {
		if (hole.to < from || hole.from > span.to) {
			continue;
		}
		if (hole.from > from) {
			parts.push({ from, to: addDays(hole.from, -1) });
		}
		from = addDays(hole.to, 1);
	}
	if (from <= span.to) {
		parts.push({ from, to: span.to });
	}
	return parts;
}

/** The days of `span` that lie in `limits`, if any. */
export function daysWithin(
	span: DaySpan,
	limits: DaySpan,
): DaySpan | undefined {
	const from = span.from > limits.from ? span.from : limits.from;
	const to = span.to < limits.to ? span.to : limits.to;
	return from <= to ? { from, to } : undefined;
}

/**
 * The days an ordinary read leaves out: those asked for on their own, and the refused ones that
 * were given up, which would take the days around them down again.
 */
export const setApart = (owed: readonly OwedSpan[]): OwedSpan[] =>
	owed.filter((span) => !(isGivenUp(span) && span.read));

/** "stopped": the source would refuse the next read too (a lost sign-in, a rate limit). */
export type OwedRead =
	| {
			outcome: "read";
			/** The first and the last day of the records that could not be read, if any. */
			unreadable?: DaySpan | undefined;
	  }
	/** `counts: false`: refused, but the day could not yet be asked for apart from its neighbours. */
	| { outcome: "refused"; counts?: boolean }
	| { outcome: "stopped" };

export class DayDebt {
	/** What this run stopped asking for. */
	readonly gaveUp: OwedSpan[] = [];
	private readonly today: string;
	/** Still to be asked for in this run. */
	private waiting: OwedSpan[];
	/** Asked for in this run, or not wanted in it. */
	private readonly kept: OwedSpan[];

	constructor(saved: readonly OwedSpan[], today: string) {
		this.today = today;
		this.waiting = saved.filter((span) => !isGivenUp(span));
		this.kept = saved.filter(isGivenUp);
	}

	/** Days this run did not get to. */
	add(span: DaySpan): void {
		this.waiting.push(span);
	}

	/** Days the source refused: a stretch is asked for in halves, a single day has had its try. */
	refused(span: OwedSpan, counts = true): void {
		const days = dayCount(span);
		if (days === 1) {
			this.missed(span, counts);
			return;
		}
		const middle = addDays(span.from, Math.floor(days / 2));
		this.waiting.push(
			{ ...span, to: addDays(middle, -1) },
			{ ...span, from: middle },
		);
	}

	/** Days that hold a record the connector cannot read. */
	unreadable(span: OwedSpan): void {
		this.missed({ ...span, read: true }, true);
	}

	private missed(span: OwedSpan, counts: boolean): void {
		const now = counts ? countTry(span, this.today) : span;
		if (isGivenUp(now)) {
			this.gaveUp.push(now);
		}
		this.kept.push(now);
	}

	/** Whether an unreadable record of this day has been reported and given up before. */
	isGivenUpOn(day: string): boolean {
		return this.kept.some(
			(span) => isGivenUp(span) && span.from <= day && day <= span.to,
		);
	}

	/**
	 * Takes the owed days within `limits` out of `waiting`, at most `size` days each. The shortest
	 * stretch comes first, so that one is split to its refused day before the next is begun; days
	 * that had their try today come last.
	 */
	private take(limits: DaySpan, size: number): OwedSpan[] {
		const taken: OwedSpan[] = [];
		for (const span of this.waiting) {
			const inside = daysWithin(span, limits);
			for (const part of withoutDays(span, inside ? [inside] : []))
				this.kept.push({ ...span, ...part });
			if (!inside) continue;
			for (let { from } = inside; from <= inside.to; ) {
				const end = addDays(from, size - 1);
				const to = end < inside.to ? end : inside.to;
				taken.push({ ...span, from, to });
				from = addDays(end, 1);
			}
		}
		this.waiting = [];
		const last = (span: OwedSpan) => Number(span.tried === this.today);
		return taken.sort(
			(a, b) =>
				last(a) - last(b) ||
				dayCount(a) - dayCount(b) ||
				(a.from > b.from ? -1 : 1),
		);
	}

	/** Asks for the owed days within `limits`, at most `size` days a read. */
	async pay(
		limits: DaySpan,
		size: number,
		read: (span: OwedSpan) => Promise<OwedRead>,
	): Promise<void> {
		let reads = 0;
		let refusals = 0;
		for (const first of this.take(limits, size)) {
			// One stretch at a time, and its halves before the next one.
			this.waiting = [first];
			for (const span of this.waiting) {
				if (reads >= OWED_READS_PER_RUN || refusals >= REFUSALS_IN_A_ROW) {
					this.kept.push(span);
					continue;
				}
				reads += 1;
				const answer = await read(span);
				refusals = answer.outcome === "refused" ? refusals + 1 : 0;
				if (answer.outcome === "stopped") {
					reads = OWED_READS_PER_RUN;
					this.kept.push(span);
				} else if (answer.outcome === "refused")
					this.refused(span, answer.counts);
				else if (answer.unreadable)
					// Tries of a refusal are not tries of the records now found unreadable.
					this.unreadable({
						...answer.unreadable,
						...(span.read ? readTries(span) : {}),
					});
			}
		}
		this.waiting = [];
	}

	/** What the position must name. Days given up are kept while a run still reads around them. */
	owed(readAgainFrom: string): OwedSpan[] {
		return [...this.kept, ...this.waiting]
			.filter((span) => !isGivenUp(span) || span.to >= readAgainFrom)
			.sort((a, b) => (a.from < b.from ? -1 : 1));
	}
}
