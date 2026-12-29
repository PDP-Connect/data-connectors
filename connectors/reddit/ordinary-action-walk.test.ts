// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { paginate, type RedditListingFetch } from "./index.ts";
import type { RedditChild } from "./types.ts";

const post = (name: string, created: number, score: number): RedditChild => ({
	kind: "t3",
	data: { name, created_utc: created, title: "Invented garden post", score },
});
const comment = (name: string, created: number): RedditChild => ({
	kind: "t1",
	data: { name, created_utc: created, body: "Invented gardening note" },
});

async function walk(first: RedditChild[], second: RedditChild[]) {
	const afters: Array<string | null> = [];
	// Every response is invented and local; no browser session or network.
	const fetchPage: RedditListingFetch = async (path) => {
		const after = new URL(path, "https://example.invalid").searchParams.get("after");
		afters.push(after);
		if (after === null) return { status: 200, json: { data: { children: first, after: "fixture-next" } } };
		assert.equal(after, "fixture-next");
		return { status: 200, json: { data: { children: second, after: null } } };
	};
	const result = await paginate(
		fetchPage, "/fixture/upvoted.json", null, null, async () => {},
		undefined, undefined, undefined, undefined, "action",
	);
	assert.deepEqual(afters, [null, "fixture-next"]);
	assert.equal(result.truncated, false);
	return result.children;
}

test("a shifted action listing collapses a cross-page overlap without dropping either kind", async () => {
	const repeated = post("t3_same", 300, 9);
	const rows = await walk(
		[repeated, comment("t1_same", 200)],
		[repeated, post("t3_tail", 100, 1)],
	);
	assert.deepEqual(rows.map(row => row.data.name), ["t3_same", "t1_same", "t3_tail"]);
});

test("a repeated action item with different fields does not overwrite its first sighting", async () => {
	const rows = await walk(
		[post("t3_repeat", 300, 20), post("t3_middle", 200, 4)],
		[post("t3_repeat", 300, 11), post("t3_tail", 100, 1)],
	);
	assert.equal(rows.find(row => row.data.name === "t3_repeat")?.data.score, 20);
});

test("action listing order follows the action rather than the item's creation time", async () => {
	const rows = await walk(
		[post("t3_ancient", 100, 9), post("t3_recent", 300, 2)],
		[post("t3_older", 200, 4)],
	);
	assert.deepEqual(rows.map(row => row.data.name), ["t3_ancient", "t3_recent", "t3_older"]);
});
