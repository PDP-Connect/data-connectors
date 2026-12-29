// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Workouts and sleeps that WHOOP no longer has: the member deleted one, or
 * joined it into another, which takes its id away.
 *
 * Only the days that each run reads again are watched. An activity is removed
 * when two whole reads in a row show the list of its cycle without it, and no
 * other cycle has it. A cycle that WHOOP answers without a list proves nothing.
 */

/** Activities by id, each with its start: a removal needs it to pass a date limit. */
type Starts = Record<string, string>;
interface WatchedCycle {
	start: string;
	activities: Starts;
	/** Those of `activities` that the last whole read did not show. */
	missing?: string[];
}
export type WatchedActivities = Record<string, WatchedCycle>;
export interface Removal extends Record<string, unknown> {
	deleted: true;
	id: string;
	start_at: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const isInstant = (value: unknown): value is string =>
	typeof value === "string" && !Number.isNaN(Date.parse(value));

function readWatched(saved: unknown): Map<string, WatchedCycle> {
	const watched = new Map<string, WatchedCycle>();
	if (!(isObject(saved) && isObject(saved.watched))) return watched;
	for (const [id, cycle] of Object.entries(saved.watched)) {
		if (!(isObject(cycle) && isInstant(cycle.start))) continue;
		if (!isObject(cycle.activities)) continue;
		const { missing } = cycle;
		watched.set(id, {
			start: cycle.start,
			activities: Object.fromEntries(
				Object.entries(cycle.activities).filter(
					(entry): entry is [string, string] => isInstant(entry[1]),
				),
			),
			...(Array.isArray(missing) ? { missing } : {}),
		});
	}
	return watched;
}

export class RemovedActivities {
	private readonly before: ReadonlyMap<string, WatchedCycle>;
	private readonly read = new Map<string, WatchedCycle>();
	private readonly shown = new Set<string>();
	private unreadable = false;

	constructor(saved: unknown) {
		this.before = readWatched(saved);
	}

	/** One cycle as read. `listed`: WHOOP answered a list of these activities. */
	take(
		cycle: { id: string; startAt: string },
		activities: Readonly<Starts>,
		{ listed, readable }: { listed: boolean; readable: boolean },
	): void {
		for (const id of Object.keys(activities)) this.shown.add(id);
		// An activity that cannot be read may be the one that seems to be gone.
		if (!readable) this.unreadable = true;
		if (listed) {
			this.read.set(cycle.id, { start: cycle.startAt, activities });
		}
	}

	/**
	 * What to remove, and what to watch from now on: the cycles from `since`.
	 * `whole`: the run read all it had to and nothing in it was unreadable.
	 * `from`: where the run delivers from. The cycles before it were read in part
	 * only, so an activity of an older cycle can be in one that was not read.
	 */
	finish(run: { whole: boolean; from: number; since: number }): {
		removed: Removal[];
		watched: WatchedActivities;
	} {
		const removed: Removal[] = [];
		const watched: WatchedActivities = {};
		for (const id of new Set([...this.before.keys(), ...this.read.keys()])) {
			const before = this.before.get(id);
			const now = this.read.get(id);
			const start = now?.start ?? before?.start ?? "";
			const absent = Object.entries(before?.activities ?? {}).filter(
				([activity]) => !this.shown.has(activity),
			);
			let missing = absent
				.map(([activity]) => activity)
				.filter((activity) => before?.missing?.includes(activity));
			let kept = absent;
			const proves =
				run.whole &&
				!this.unreadable &&
				now !== undefined &&
				Date.parse(start) >= run.from;
			if (proves) {
				const gone = new Set(missing);
				kept = absent.filter(([activity]) => !gone.has(activity));
				missing = kept.map(([activity]) => activity);
				for (const [activity, startAt] of absent) {
					if (gone.has(activity)) {
						removed.push({ id: activity, start_at: startAt, deleted: true });
					}
				}
			}
			const activities = {
				...(now ? Object.fromEntries(kept) : before?.activities),
				...now?.activities,
			};
			if (Date.parse(start) < run.since || Object.keys(activities).length === 0)
				continue;
			watched[id] = {
				start,
				activities,
				...(missing.length > 0 ? { missing } : {}),
			};
		}
		return { removed, watched };
	}
}
