// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The `usage_summary` record: exact totals over the whole library list, with
 * no titles, authors or text. Books are added one at a time, and the
 * unfinished totals are plain JSON, so a read that spans several runs keeps
 * them in its saved position.
 */

import type { z } from "zod";
import type { wholeSummarySchema } from "./schemas.ts";
import type { PrintBookRecord } from "./types.ts";

export type UsageSummary = z.infer<typeof wholeSummarySchema>;
type Tally = Record<string, number>;

/** The shelf key for a book with no exclusive shelf. */
export const NO_SHELF_KEY = "none";

export function emptySummary(): UsageSummary {
	return {
		average_rating_given: null,
		books_added_by_year: {},
		books_finished_by_year: {},
		books_total: 0,
		books_with_finish_date: 0,
		by_exclusive_shelf: {},
		first_added_on: null,
		first_finished_on: null,
		formats: {},
		id: "usage_summary",
		last_added_on: null,
		last_finished_on: null,
		owned_count: 0,
		pages_finished_by_year: {},
		rated_count: 0,
		rating_histogram: { "1": 0, "2": 0, "3": 0, "4": 0, "5": 0 },
		reread_books: 0,
		reviewed_count: 0,
	};
}

/** Own keys only, so a shelf named `constructor` counts like any other. */
function bump(tally: Tally, key: string, by = 1): void {
	tally[key] = (Object.hasOwn(tally, key) ? (tally[key] ?? 0) : 0) + by;
}

const earliest = (a: string | null, b: string): string =>
	a === null || b < a ? b : a;
const latest = (a: string | null, b: string): string =>
	a === null || b > a ? b : a;

/** Add one book to the totals, in place. */
export function addBook(summary: UsageSummary, book: PrintBookRecord): void {
	summary.books_total += 1;
	bump(summary.by_exclusive_shelf, book.exclusive_shelf ?? NO_SHELF_KEY);
	if (book.format) bump(summary.formats, book.format);
	if (book.owned === true) summary.owned_count += 1;
	if (book.has_review) summary.reviewed_count += 1;
	if ((book.read_count ?? 0) > 1) summary.reread_books += 1;
	if (book.rating !== null) {
		summary.rated_count += 1;
		summary.rating_histogram[
			String(book.rating) as keyof UsageSummary["rating_histogram"]
		] += 1;
	}
	if (book.added_on) {
		bump(summary.books_added_by_year, book.added_on.slice(0, 4));
		summary.first_added_on = earliest(summary.first_added_on, book.added_on);
		summary.last_added_on = latest(summary.last_added_on, book.added_on);
	}
	for (const { finished_on: day } of book.reading_sessions) {
		if (!day) continue;
		summary.first_finished_on = earliest(summary.first_finished_on, day);
		summary.last_finished_on = latest(summary.last_finished_on, day);
	}
	if (book.finished_on) {
		const year = book.finished_on.slice(0, 4);
		summary.books_with_finish_date += 1;
		bump(summary.books_finished_by_year, year);
		if (book.num_pages) {
			bump(summary.pages_finished_by_year, year, book.num_pages);
		}
	}
}

const sorted = (tally: Tally): Tally =>
	Object.fromEntries(
		Object.entries(tally).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
	);

/** The record to save, once every book was added. */
export function finishedSummary(summary: UsageSummary): UsageSummary {
	const stars = Object.entries(summary.rating_histogram).reduce(
		(sum, [rating, books]) => sum + Number(rating) * books,
		0,
	);
	return {
		...summary,
		average_rating_given:
			summary.rated_count === 0
				? null
				: Math.round((stars / summary.rated_count) * 100) / 100,
		books_added_by_year: sorted(summary.books_added_by_year),
		books_finished_by_year: sorted(summary.books_finished_by_year),
		by_exclusive_shelf: sorted(summary.by_exclusive_shelf),
		formats: sorted(summary.formats),
		pages_finished_by_year: sorted(summary.pages_finished_by_year),
	};
}
