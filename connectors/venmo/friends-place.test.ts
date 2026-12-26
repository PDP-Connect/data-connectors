// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The saved place of a friends list that takes several syncs. All made up. */

import assert from "node:assert/strict";
import { test } from "node:test";
import type {
	BrowserCollectContext,
	EmittedMessage,
	RecordData,
	StreamScope,
} from "../../packages/polyfill-connectors/src/connector-runtime.ts";
import { savedState } from "../../packages/polyfill-connectors/src/save-rule-test-helper.ts";
import { collectAllStreams, type VenmoPageFetch } from "./index.ts";

const PAGE = 2;
const friendsOf = (owner: string, count: number): string[] =>
	Array.from({ length: count }, (_, i) => `${owner}0${100 + i}`);

function venmo(lists: Record<string, string[]>) {
	let state: Record<string, unknown> = {};
	return {
		place: () => state.friends as Record<string, unknown>,
		give(friends: Record<string, unknown>): void {
			state = { friends };
		},
		/** One sync of at most `pages` pages: what it asked for and what it sent. */
		async sync(
			owner: string,
			pages: number,
			collectionMode: "incremental" | "full_refresh" = "incremental",
		) {
			const offsets: number[] = [];
			const sent: string[] = [];
			const messages: EmittedMessage[] = [];
			const fetchPath: VenmoPageFetch = async (path, query) => {
				assert.equal(path, `/users/${owner}/friends`);
				const offset = Number(query?.offset);
				offsets.push(offset);
				const data = (lists[owner] ?? [])
					.slice(offset, offset + PAGE)
					.map((id) => ({
						id,
						username: `user-${id}`,
						display_name: `Friend ${id}`,
					}));
				return { status: 200, body: JSON.stringify({ data }) };
			};
			await collectAllStreams(
				{
					collectionMode,
					requested: new Map<string, StreamScope>([
						["friends", { name: "friends" }],
					]),
					state,
					emit: async (message: EmittedMessage) => {
						messages.push(message);
					},
					emitRecord: async (_stream: string, data: RecordData) => {
						sent.push(String(data.id));
					},
					progress: async () => undefined,
					reportStreamFailure: async () => undefined,
				} as unknown as BrowserCollectContext,
				fetchPath,
				owner,
				null,
				async () => undefined,
				pages,
			);
			state = savedState("venmo", {
				messages,
				prior: state,
				requested: ["friends"],
			});
			return { offsets, sent, messages };
		},
	};
}

test("a full refresh of the friends reads from the top and not from the saved place", async () => {
	const app = venmo({ "1": friendsOf("1", 12) });
	await app.sync("1", 3);
	const { offsets } = await app.sync("1", 3, "full_refresh");
	assert.deepEqual(offsets, [0, 2, 4]);
});

test("after a change of the account the saved place of the friends is not used", async () => {
	const app = venmo({ "1": friendsOf("1", 12), "2": friendsOf("2", 12) });
	await app.sync("1", 3);
	assert.equal(app.place().owner_id, "1");
	const { offsets, sent } = await app.sync("2", 3);
	assert.deepEqual(offsets, [0, 2, 4]);
	assert.deepEqual(sent, friendsOf("2", 6));
	assert.equal(app.place().owner_id, "2");
	const got = new Set(sent);
	for (let i = 0; i < 4; i++)
		for (const id of (await app.sync("2", 3)).sent) got.add(id);
	assert.deepEqual([...got].sort(), friendsOf("2", 12));
});

test("a friends place without an account comes from an earlier version: once from the top", async () => {
	const app = venmo({ "1": friendsOf("1", 12) });
	await app.sync("1", 3);
	const { owner_id: _, ...earlier } = app.place();
	app.give(earlier);
	assert.deepEqual((await app.sync("1", 3)).offsets, [0, 2, 4]);
	const next = await app.sync("1", 3);
	assert.ok(next.offsets.some((offset) => offset > 4), "goes on from the place");
});

test("no friend of a long list is sent twice, also after the list was read to its end", async () => {
	const app = venmo({ "1": friendsOf("1", 14) });
	const sent: string[] = [];
	for (let i = 0; i < 9; i++) sent.push(...(await app.sync("1", 4)).sent);
	assert.deepEqual([...sent].sort(), friendsOf("1", 14));
});

test("a friends list read whole from the top still forgets who is gone", async () => {
	const lists = { "1": friendsOf("1", 4) };
	const app = venmo(lists);
	await app.sync("1", 9);
	lists["1"] = friendsOf("1", 3);
	await app.sync("1", 9);
	assert.deepEqual(
		Object.keys(app.place().fingerprints as object).sort(),
		friendsOf("1", 3),
	);
});

test("full refresh sends known friends, retains the old list until a full read", async () => {
	const lists={"1":friendsOf("1",4)};
	const app=venmo(lists);
	const first=await app.sync("1",10);
	assert.deepEqual(first.sent,lists["1"]);
	assert.deepEqual((await app.sync("1",10)).sent,[]);
	lists["1"].pop();
	const refreshed=await app.sync("1",10,"full_refresh");
	assert.deepEqual(refreshed.sent,lists["1"]);
	assert.deepEqual(Object.keys(app.place().fingerprints as object).sort(),lists["1"].sort());
	assert.deepEqual((await app.sync("1",10)).sent,[]);
});
