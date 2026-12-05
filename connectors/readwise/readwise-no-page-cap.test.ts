// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { collectReadwise } from "./index.ts";

function fixture() {
	const messages: Array<Parameters<Parameters<typeof collectReadwise>[0]["emit"]>[0]> = [];
	const ctx: Parameters<typeof collectReadwise>[0] = {
		requested: new Map([["books", { name: "books" }]]),
		state: {},
		credentials: { READWISE_ACCESS_TOKEN: "synthetic-token" },
		collectionMode: "full_refresh",
		emittedAt: "2026-01-01T00:10:00.000Z",
		emit: async (message) => { messages.push(message); },
		emitRecord: async () => { throw new Error("unexpected record"); },
		progress: async () => {},
	};
	return { ctx, messages };
}

test("walks 1200 Readwise export pages and saves the completed checkpoint", async () => {
	const { ctx, messages } = fixture();
	let read = 0;
	await collectReadwise(ctx, async (_token, cursor) => {
		assert.equal(cursor, read === 0 ? null : String(read));
		read += 1;
		return { results: [], nextPageCursor: read === 1200 ? null : String(read) };
	});
	assert.equal(read, 1200);
	assert.ok(messages.some((message) => message.type === "STATE" && message.stream === "books"));
});

test("a repeated export cursor still fails without advancing the checkpoint", async () => {
	const { ctx, messages } = fixture();
	await assert.rejects(collectReadwise(ctx, async () => ({ results: [], nextPageCursor: "repeat" })), /readwise_pagination_cycle/);
	assert.ok(!messages.some((message) => message.type === "STATE"));
});
