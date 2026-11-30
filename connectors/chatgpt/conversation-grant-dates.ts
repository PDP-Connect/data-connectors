// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { isOutsideTimeRange } from "../../packages/polyfill-connectors/src/time-range.ts";
import { CONVERSATION_DETAIL_IDS_MAX } from "./conversation-detail-progress.ts";
import { NOT_FOUND_ID_MAX_LENGTH } from "./detail-not-found.ts";
import { tsToIso } from "./parsers.ts";
import type { ConversationListItem } from "./types.ts";

type Listing = "primary" | "search";
type Answer = "unknown" | "inside" | "outside" | "conflict";
type Answers = Record<Listing, Answer>;
type StoredRow = [string, Answer, Answer];
const empty = (): Answers => ({ primary: "unknown", search: "unknown" });

function combine(a: Answer, b: Answer): Answer {
	if (a === "unknown") return b;
	if (b === "unknown" || a === b) return a;
	return "conflict";
}

function isAnswer(value: unknown): value is Answer {
	return (
		value === "unknown" ||
		value === "inside" ||
		value === "outside" ||
		value === "conflict"
	);
}

// Only unresolved IDs and the listings' answers cross a paging boundary.
// An affirmative answer in a saved cursor can never authorize a detail read:
// the next run still needs a freshly listed, in-range date for that ID.
export class ConversationGrantDates {
	private readonly range: { since?: string; until?: string };
	private readonly key: string;
	private readonly prior = new Map<string, Answers>();
	private readonly current = new Map<string, Partial<Answers>>();
	private readonly insideDates = new Map<string, string>();
	private readonly resources: Set<string> | undefined;
	readonly pending: StoredRow[] = [];

	constructor(
		range: { since?: string; until?: string },
		resources: readonly string[] | undefined,
		cursor: unknown,
	) {
		this.range = range;
		this.resources = resources && new Set(resources);
		this.key = JSON.stringify([
			range.since,
			range.until,
			resources?.toSorted(),
		]);
		if (!cursor || typeof cursor !== "object" || !("grant_dates" in cursor))
			return;
		const saved = cursor.grant_dates;
		if (
			!saved ||
			typeof saved !== "object" ||
			!("grant" in saved) ||
			saved.grant !== this.key
		)
			return;
		if (
			!("pending" in saved) ||
			!Array.isArray(saved.pending) ||
			saved.pending.length > CONVERSATION_DETAIL_IDS_MAX
		) {
			throw new Error("Invalid ChatGPT conversation date checkpoint");
		}
		for (const row of saved.pending) {
			if (
				!Array.isArray(row) ||
				row.length !== 3 ||
				typeof row[0] !== "string" ||
				!row[0].length ||
				row[0].length > NOT_FOUND_ID_MAX_LENGTH ||
				!isAnswer(row[1]) ||
				!isAnswer(row[2])
			) {
				throw new Error("Invalid ChatGPT conversation date obligation");
			}
			this.prior.set(row[0], { primary: row[1], search: row[2] });
		}
	}

	observe(list: Listing, row: ConversationListItem): ConversationListItem {
		if (this.resources && !this.resources.has(row.id)) return row;
		const answers = this.current.get(row.id) ?? {};
		const date = tsToIso(row.update_time);
		const answer =
			date === null
				? "unknown"
				: isOutsideTimeRange(this.range, date)
					? "outside"
					: "inside";
		answers[list] = combine(answers[list] ?? "unknown", answer);
		this.current.set(row.id, answers);
		if (answer === "inside" && date !== null)
			this.insideDates.set(row.id, date);
		const fallback = this.insideDates.get(row.id);
		return date === null && fallback !== undefined
			? { ...row, update_time: fallback }
			: row;
	}

	finish(completeFromTop: Record<Listing, boolean>): void {
		for (const id of new Set([...this.prior.keys(), ...this.current.keys()])) {
			const fresh = this.current.get(id);
			const prior = this.prior.get(id) ?? empty();
			const primary =
				fresh?.primary ?? (completeFromTop.primary ? "unknown" : prior.primary);
			const search =
				fresh?.search ?? (completeFromTop.search ? "unknown" : prior.search);
			const answer = combine(primary, search);
			if (answer === "inside" && this.insideDates.has(id)) continue;
			this.insideDates.delete(id);
			if (answer !== "outside") this.pending.push([id, primary, search]);
		}
	}

	get hasPrior(): boolean {
		return this.prior.size > 0;
	}

	// A date recovered on retry may precede even the original detail cursor.
	// Reopen that interval so the normal planner and its checkpoints own it.
	oldestRecovered(): number | null {
		let oldest: number | null = null;
		for (const id of this.prior.keys()) {
			const date = this.insideDates.get(id);
			if (date) oldest = Math.min(oldest ?? Infinity, Date.parse(date));
		}
		return oldest;
	}

	selected(row: ConversationListItem): ConversationListItem[] {
		const date = this.insideDates.get(row.id);
		if (date === undefined) return [];
		return [
			tsToIso(row.update_time) === null ? { ...row, update_time: date } : row,
		];
	}

	checkpoint() {
		if (
			this.pending.length > CONVERSATION_DETAIL_IDS_MAX ||
			this.pending.some(([id]) => id.length > NOT_FOUND_ID_MAX_LENGTH)
		) {
			return null;
		}
		return { grant: this.key, pending: this.pending };
	}
}
