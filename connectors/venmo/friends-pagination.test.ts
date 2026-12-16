// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fetchAllFriends, type VenmoPageFetch } from "./index.ts";
import type { VenmoUser } from "./types.ts";

const noopProgress = async (): Promise<void> => {};
const noDelay = async (): Promise<void> => {};

/**
 * Fake friends endpoint keyed by the requested offset. An offset with no
 * scripted page returns an empty page, like an exhausted walk.
 */
function fakeFriendsFetch(pagesByOffset: Record<number, string[]>): {
	fetchPath: VenmoPageFetch;
	offsets: number[];
} {
	const offsets: number[] = [];
	const fetchPath: VenmoPageFetch = async (_path, query) => {
		const offset = Number(query?.offset ?? "0");
		offsets.push(offset);
		const ids = pagesByOffset[offset] ?? [];
		const data: VenmoUser[] = ids.map((id) => ({ id }));
		return { status: 200, body: JSON.stringify({ data }) };
	};
	return { fetchPath, offsets };
}

describe("fetchAllFriends pagination", () => {
	it("ends incomplete when a non-empty page repeats already-seen friends", async () => {
		const { fetchPath, offsets } = fakeFriendsFetch({
			0: ["a", "b"],
			2: ["a", "b"],
			4: ["c"],
		});
		const result = await fetchAllFriends(
			fetchPath,
			"owner-1",
			noopProgress,
			noDelay,
		);
		assert.deepEqual(offsets, [0, 2]);
		assert.deepEqual(
			result.friends.map((friend) => friend.id),
			["a", "b"],
		);
		assert.equal(result.no_progress, true);
		// The repeated page is not marked read: its position is saved so a
		// later run retries from there.
		assert.equal(result.truncated, true);
		assert.deepEqual(result.saved_intervals, [
			{ start_offset: 2, end_offset: null, overlap: 2 },
		]);
	});

	it("walks to an empty page and completes", async () => {
		const { fetchPath, offsets } = fakeFriendsFetch({
			0: ["a", "b"],
			2: ["c"],
			3: [],
		});
		const result = await fetchAllFriends(
			fetchPath,
			"owner-1",
			noopProgress,
			noDelay,
		);
		assert.deepEqual(offsets, [0, 2, 3]);
		assert.deepEqual(
			result.friends.map((friend) => friend.id),
			["a", "b", "c"],
		);
		assert.equal(result.no_progress, false);
		assert.equal(result.truncated, false);
	});

	it("dedupes a partial overlap and still completes", async () => {
		const { fetchPath, offsets } = fakeFriendsFetch({
			0: ["a", "b"],
			2: ["b", "c"],
			4: [],
		});
		const result = await fetchAllFriends(
			fetchPath,
			"owner-1",
			noopProgress,
			noDelay,
		);
		assert.deepEqual(offsets, [0, 2, 4]);
		assert.deepEqual(
			result.friends.map((friend) => friend.id),
			["a", "b", "c"],
		);
		assert.equal(result.no_progress, false);
		assert.equal(result.truncated, false);
	});
});

describe("Venmo friends distinct pages and checkpoint retention", () => {
	it("continues through a distinct page containing only previously seen ids", async () => {
		const { fetchPath, offsets } = fakeFriendsFetch({
			0: ["a", "b"],
			2: ["b", "c"],
			4: ["a", "c"],
			6: ["d"],
		});
		const result = await fetchAllFriends(
			fetchPath,
			"owner-1",
			noopProgress,
			noDelay,
		);
		assert.deepEqual(offsets, [0, 2, 4, 6, 7]);
		assert.deepEqual(
			result.friends.map((friend) => friend.id),
			["a", "b", "c", "d"],
		);
		assert.equal(result.no_progress, false);
		assert.equal(result.truncated, false);
	});

	it("still stops before later offsets when an exact page id set repeats out of order", async () => {
		const { fetchPath, offsets } = fakeFriendsFetch({
			0: ["a", "b"],
			2: ["b", "c"],
			4: ["b", "a"],
			6: ["d"],
		});
		const result = await fetchAllFriends(
			fetchPath,
			"owner-1",
			noopProgress,
			noDelay,
		);
		assert.deepEqual(offsets, [0, 2, 4]);
		assert.deepEqual(
			result.friends.map((friend) => friend.id),
			["a", "b", "c"],
		);
		assert.equal(result.no_progress, true);
	});
});

describe("fetchAllFriends saved-position resume", () => {
	it("run 1 over a larger-than-cap list emits the head, stays incomplete and saves a position", async () => {
		const { fetchPath, offsets } = fakeFriendsFetch({
			0: ["a", "b"],
			2: ["c", "d"],
			4: ["e", "f"],
			6: [],
		});
		const result = await fetchAllFriends(
			fetchPath,
			"owner-1",
			noopProgress,
			noDelay,
			{
				maxPages: 2,
			},
		);
		assert.deepEqual(offsets, [0, 2]);
		assert.deepEqual(
			result.friends.map((friend) => friend.id),
			["a", "b", "c", "d"],
		);
		assert.equal(result.truncated, true);
		assert.equal(result.no_progress, false);
		assert.deepEqual(result.saved_intervals, [
			{ start_offset: 4, end_offset: null, overlap: 2 },
		]);
	});

	it("run 2 sees a newly added friend and continues the tail, still incomplete", async () => {
		// "new" joined at the head, shifting every later offset by one.
		const { fetchPath } = fakeFriendsFetch({
			0: ["new", "a"],
			2: ["b", "c"],
			4: ["d", "e"],
			6: ["f"],
			7: [],
		});
		const result = await fetchAllFriends(
			fetchPath,
			"owner-1",
			noopProgress,
			noDelay,
			{
				maxPages: 4,
				savedIntervals: [{ start_offset: 4, end_offset: null, overlap: 2 }],
			},
		);
		const ids = result.friends.map((friend) => friend.id);
		assert.ok(ids.includes("new"), "head refresh reads the newly added friend");
		assert.ok(
			ids.includes("e"),
			"saved position continues into the unread tail",
		);
		assert.equal(
			new Set(ids).size,
			ids.length,
			"no duplicates across the boundary",
		);
		assert.equal(result.truncated, true);
		assert.equal(result.no_progress, false);
		// The head gap stays separate from the tail instead of merging
		// into it, so the tail advances to 7 in this run and the gap
		// is walked after it.
		assert.deepEqual(result.saved_intervals, [
			{ start_offset: 2, end_offset: 4, overlap: 2 },
			{ start_offset: 7, end_offset: null, overlap: 1 },
		]);
	});

	it("completes only after the terminal page, clearing the saved position", async () => {
		const { fetchPath, offsets } = fakeFriendsFetch({
			0: ["new", "a"],
			2: ["b", "c"],
			4: ["d", "e"],
			6: ["f"],
			7: [],
		});
		const result = await fetchAllFriends(
			fetchPath,
			"owner-1",
			noopProgress,
			noDelay,
			{
				maxPages: 6,
				savedIntervals: [{ start_offset: 6, end_offset: null, overlap: 2 }],
			},
		);
		assert.ok(offsets.includes(7), "walk reached the terminal empty page");
		assert.deepEqual(
			result.friends.map((friend) => friend.id),
			["new", "a", "b", "c", "d", "e", "f"],
		);
		assert.equal(result.truncated, false);
		assert.equal(result.no_progress, false);
		assert.deepEqual(result.saved_intervals, []);
	});

	it("advances and completes over consecutive same-budget runs", async () => {
		// Production-like ratios at small scale: page size 2, budget 8
		// pages per run (head refresh 2, tail 6), 40 friends. On the
		// base the head gap merged with the tail, run 2 resumed near
		// the head refresh and saved start_offset 14 (behind run 1's
		// 16), and every later run repeated that fixed point.
		const pages: Record<number, string[]> = {};
		for (let offset = 0; offset < 40; offset += 2) {
			pages[offset] = [`f${offset}`, `f${offset + 1}`];
		}
		pages[40] = [];
		const { fetchPath } = fakeFriendsFetch(pages);
		const seen = new Set<string>();
		let savedIntervals:
			| { start_offset: number; end_offset: number | null; overlap: number }[]
			| undefined;
		let firstSavedStart = -1;
		let completed = false;
		for (let run = 0; run < 6 && !completed; run += 1) {
			const result = await fetchAllFriends(
				fetchPath,
				"owner-1",
				noopProgress,
				noDelay,
				{ maxPages: 8, savedIntervals },
			);
			for (const friend of result.friends) seen.add(friend.id);
			if (!result.truncated) {
				completed = true;
				assert.deepEqual(result.saved_intervals, []);
				break;
			}
			const tailStart = Math.max(
				...result.saved_intervals.map((interval) => interval.start_offset),
			);
			if (run === 0) {
				firstSavedStart = tailStart;
			} else if (run === 1) {
				assert.ok(
					tailStart > firstSavedStart,
					"second same-budget run advances the tail",
				);
			}
			savedIntervals = result.saved_intervals;
		}
		assert.equal(completed, true, "same-budget runs eventually complete");
		assert.equal(seen.size, 40, "every friend is read across the runs");
	});
});
