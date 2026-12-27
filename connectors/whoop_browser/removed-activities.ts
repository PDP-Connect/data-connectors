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

interface WatchedCycle {
	readonly start: number;
	readonly ids: readonly string[];
	/** Those of `ids` that the last whole read did not show. */
	readonly missing: readonly string[];
}
type SavedCycle = { start: string; ids: string[]; missing?: string[] };
export type WatchedActivities = Record<string, SavedCycle>;

const strings = (value: unknown): string[] =>
	Array.isArray(value)
		? value.filter((id): id is string => typeof id === "string")
		: [];

function readWatched(saved: unknown): Map<string, WatchedCycle> {
	const watched = new Map<string, WatchedCycle>();
	const cycles = (saved as { watched?: unknown } | null | undefined)?.watched;
	if (typeof cycles !== "object" || cycles === null) return watched;
	for (const [id, entry] of Object.entries(cycles)) {
		const cycle = (entry ?? {}) as Partial<SavedCycle>;
		const start = Date.parse(String(cycle.start));
		if (Number.isNaN(start)) continue;
		watched.set(id, {
			start,
			ids: strings(cycle.ids),
			missing: strings(cycle.missing),
		});
	}
	return watched;
}

export class RemovedActivities {
	private readonly before: ReadonlyMap<string, WatchedCycle>;
	private readonly read = new Map<
		string,
		{ start: number; ids: readonly string[] }
	>();
	private readonly shown = new Set<string>();

	constructor(saved: unknown) {
		this.before = readWatched(saved);
	}

	/** One cycle as read. `listed`: WHOOP answered a list of these activities. */
	take(
		cycle: { id: string; startMs: number },
		ids: readonly string[],
		listed: boolean,
	): void {
		for (const id of ids) this.shown.add(id);
		if (listed) this.read.set(cycle.id, { start: cycle.startMs, ids });
	}

	/**
	 * What to remove, and what to watch from now on: the cycles from `since`.
	 * `whole`: the run read all it had to and nothing in it was unreadable.
	 */
	finish(
		whole: boolean,
		since: number,
	): { removed: string[]; watched: WatchedActivities } {
		const removed: string[] = [];
		const watched: WatchedActivities = {};
		for (const id of new Set([...this.before.keys(), ...this.read.keys()])) {
			const before = this.before.get(id);
			const now = this.read.get(id);
			const start = now?.start ?? before?.start ?? 0;
			const absent = (before?.ids ?? []).filter(
				(activity) => !this.shown.has(activity),
			);
			let missing = before?.missing.filter((a) => absent.includes(a)) ?? [];
			let gone: string[] = [];
			if (whole && now) {
				gone = missing;
				missing = absent.filter((activity) => !gone.includes(activity));
				removed.push(...gone);
			}
			const ids = [
				...(now?.ids ?? []),
				...(before?.ids ?? []).filter(
					(activity) =>
						!gone.includes(activity) &&
						(now === undefined || absent.includes(activity)),
				),
			];
			if (start < since || ids.length === 0) continue;
			watched[id] = {
				start: new Date(start).toISOString(),
				ids: [...new Set(ids)],
				...(missing.length > 0 ? { missing } : {}),
			};
		}
		return { removed, watched };
	}
}
