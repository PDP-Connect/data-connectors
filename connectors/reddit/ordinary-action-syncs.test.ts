// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { buildStreamTable, collectStream, type RedditListingFetch } from "./index.ts";
import { validateRecord } from "./schemas.ts";
import type { RedditChild } from "./types.ts";

const T0 = 1_700_000_000;
const post = (id: string, score: number, title = "Invented garden post"): RedditChild => ({
	kind: "t3",
	data: {
		name: id, created_utc: T0, subreddit: "synthetic", title, score,
		num_comments: 2, permalink: `/r/synthetic/comments/${id.slice(3)}/fixture/`,
		url: "https://example.invalid/fixture", selftext: "", is_self: false,
	},
});
const comment = (id: string, score: number): RedditChild => ({
	kind: "t1",
	data: {
		name: id, created_utc: T0 - 4000, subreddit: "synthetic", body: "Invented gardening note", score,
		link_id: "t3_parent", parent_id: "t3_parent", link_title: "Invented source post",
		permalink: `/r/synthetic/comments/parent/fixture/${id.slice(3)}/`,
	},
});
type Context = Parameters<typeof collectStream>[0];
type RecordRow = Parameters<Context["emitRecord"]>[1];
type SyncPages = readonly (readonly RedditChild[])[];

async function journey(runs: readonly SyncPages[]) {
	const stored = new Map<string, RecordRow>();
	let savedState: Record<string, unknown> = {};
	const stream = buildStreamTable("/fixture", "2026-12-08T12:00:00.000Z").find(s => s.name === "upvoted");
	assert.ok(stream);
	for (const pages of runs) {
		let calls = 0;
		const fetch: RedditListingFetch = async path => {
			const continuation = new URL(path, "https://example.invalid").searchParams.get("after");
			const i = calls++;
			assert.equal(continuation, i === 0 ? null : `fixture-page-${i}`);
			assert.ok(pages[i], "only the invented listing pages are read");
			return { status: 200, json: { data: {
				children: [...pages[i]!], after: i + 1 < pages.length ? `fixture-page-${i + 1}` : null,
			} } };
		};
		const observed: Record<string, unknown> = { ...savedState };
		await collectStream({
			stream, requested: new Map([["upvoted", {}], ["upvoted_stats", {}]]),
			state: savedState, fetchPath: fetch, capture: null, delay: async () => {},
			progress: async () => {},
			emit: async message => { if (message.type === "STATE") observed[message.stream] = message.cursor; },
			emitRecord: async (name, data) => {
				assert.ok(validateRecord(name, data).ok);
				stored.set(`${name}:${data.id}`, data);
			},
		});
		assert.equal(calls, pages.length);
		// A full listing intentionally emits no STATE today. Keep whatever
		// position is actually observed; never infer removal or replace data.
		savedState = observed;
	}
	return stored;
}

test("after a cross-page overlap the copied vote and metrics retain the first observation's current edit", async () => {
	const before = post("t3_repeat", 8, "Old title");
	const updated = post("t3_repeat", 20, "Edited title");
	const overlap = post("t3_repeat", 11, "Stale overlapping title");
	const other = post("t3_other", 4);
	const copy = await journey([
		[[before, other]],
		[[updated, other], [overlap]],
		[[updated, other], [overlap]],
	]);
	assert.equal(copy.get("upvoted:t3_repeat")?.title, "Edited title");
	assert.equal(copy.get("upvoted_stats:t3_repeat")?.score, 20);
	assert.equal(copy.get("upvoted_stats:t3_other")?.score, 4);
	assert.equal(copy.size, 4);
});

test("a newly voted comment in the same listing reaches both content and current stats across healthy runs", async () => {
	const existing = post("t3_same", 8);
	const newVote = comment("t1_same", 6);
	const updatedVote = comment("t1_same", 14);
	const copy = await journey([
		[[existing]],
		[[newVote], [existing]],
		[[updatedVote], [existing]],
	]);
	assert.deepEqual([...copy.keys()].sort(), [
		"upvoted:t1_same", "upvoted:t3_same", "upvoted_stats:t1_same", "upvoted_stats:t3_same",
	]);
	assert.equal(copy.get("upvoted:t1_same")?.body, "Invented gardening note");
	assert.equal(copy.get("upvoted_stats:t1_same")?.score, 14);
	assert.equal(copy.get("upvoted_stats:t3_same")?.score, 8);
});

test("a score that changes to zero replaces the old number rather than leaving it stale", async () => {
	const before = post("t3_zero", 16);
	const after = post("t3_zero", 0);
	const other = post("t3_other", 3);
	const copy = await journey([
		[[before, other]],
		[[after], [other]],
		[[after], [other]],
	]);
	assert.equal(copy.get("upvoted_stats:t3_zero")?.score, 0);
	assert.equal(copy.get("upvoted_stats:t3_other")?.score, 3);
	assert.equal(copy.size, 4);
});
