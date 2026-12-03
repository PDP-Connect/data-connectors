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
		assert.equal(result.truncated, false);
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
		const { fetchPath, offsets } = fakeFriendsFetch({ 0: ["a", "b"], 2: ["b", "c"], 4: ["a", "c"], 6: ["d"] });
		const result = await fetchAllFriends(fetchPath, "owner-1", noopProgress, noDelay);
		assert.deepEqual(offsets, [0, 2, 4, 6, 7]);
		assert.deepEqual(result.friends.map((friend) => friend.id), ["a", "b", "c", "d"]);
		assert.equal(result.no_progress, false);
		assert.equal(result.truncated, false);
	});

	it("still stops before later offsets when an exact page id set repeats out of order", async () => {
		const { fetchPath, offsets } = fakeFriendsFetch({ 0: ["a", "b"], 2: ["b", "c"], 4: ["b", "a"], 6: ["d"] });
		const result = await fetchAllFriends(fetchPath, "owner-1", noopProgress, noDelay);
		assert.deepEqual(offsets, [0, 2, 4]);
		assert.deepEqual(result.friends.map((friend) => friend.id), ["a", "b", "c"]);
		assert.equal(result.no_progress, true);
	});

});
