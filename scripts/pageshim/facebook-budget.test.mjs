// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
	collectFacebook,
	PAGE_DEADLINES,
} from "../../connectors/facebook/collect.ts";
import { CollectionOutcome } from "./collection-outcome.ts";
import { resolveFixture, resolveFixtureGraphql } from "./fixtures/facebook.mjs";

test("PageShim retains a deferred Facebook cursor and resumes it on the next run", async () => {
	const cursorCalls = [];
	const ids = new Set();
	const services = {
		open: async (url) => ({
			landedUrl: url,
			scripts: [
				...resolveFixture(url).body.matchAll(
					/<script[^>]*data-sjs[^>]*>([\s\S]*?)<\/script>/g,
				),
			].map((match) => match[1]),
		}),
		takeCaptured: () => null,
		resolveModule: async () => ({ docId: "1111111111111", provided: {} }),
		graphql: async (call) => {
			cursorCalls.push(JSON.parse(call.variables).cursor);
			const result = resolveFixtureGraphql(call);
			return {
				kind: "response",
				status: result.status,
				text: result.body,
				contentType: result.contentType,
				mitigated: null,
				url: "https://www.facebook.com/api/graphql/",
			};
		},
		scroll: async () =>
			assert.fail("PageShim fixtures do not capture scroll requests"),
		sleep: async () => undefined,
		random: () => 0,
		observesRequests: false,
		every: () => () => undefined,
	};
	const run = async (state, budget) => {
		const outcome = new CollectionOutcome("facebook.", ["friends"]);
		await collectFacebook(
			{
				requested: new Map([["friends", { name: "friends" }]]),
				state,
				emit: async (message) => {
					if (message.type === "STATE")
						outcome.checkpoint(message.stream, message.cursor);
					if (message.type === "SKIP_RESULT") outcome.skip(message);
				},
				emitRecord: async (stream, row) => {
					outcome.record(stream);
					ids.add(row.id);
				},
				progress: async () => undefined,
				reportStreamFailure: async (_stream, message) => assert.fail(message),
			},
			services,
			PAGE_DEADLINES,
			budget,
		);
		return outcome.finalize(new Set(), new Set());
	};
	const first = await run({}, 1);
	assert.equal(first.partial, true);
	assert.equal(first.streams[0].checkpoint?.cursor.next_cursor, "friends-c1");
	assert.equal(first.streams[0].confirmedEmptyInventory, false);
	assert.deepEqual(cursorCalls, []);
	const second = await run({ friends: first.streams[0].checkpoint.cursor }, 2);
	assert.equal(second.partial, false);
	assert.deepEqual(second.streams[0].checkpoint?.cursor, {});
	assert.deepEqual(cursorCalls, ["friends-c1"]);
	assert.equal(ids.size, 3);
});
