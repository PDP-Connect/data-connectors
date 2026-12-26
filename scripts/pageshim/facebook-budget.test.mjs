// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { collectFacebook, PAGE_DEADLINES } from "../../connectors/facebook/collect.ts";
import { CollectionOutcome } from "./collection-outcome.ts";
import { queryIds, resolveFixture, resolveFixtureGraphql, setTimelinePages } from "./fixtures/facebook.mjs";

const SCRIPT = /<script[^>]*data-sjs[^>]*>([\s\S]*?)<\/script>/g;

test("PageShim keeps the place of a posts list at its page limit, and the next run goes on from it", async () => {
	const cursors = [];
	const ids = new Set();
	const services = {
		open: async (url) => ({
			landedUrl: url,
			scripts: [...resolveFixture(url).body.matchAll(SCRIPT)].map((match) => match[1]),
		}),
		takeCaptured: () => null,
		resolveModule: async (name) => ({ docId: queryIds[name], provided: {} }),
		graphql: async (call) => {
			cursors.push(JSON.parse(call.variables).cursor);
			const { body, contentType, status } = resolveFixtureGraphql(call);
			return { kind: "response", status, text: body, contentType, mitigated: null, url: "https://www.facebook.com/api/graphql/" };
		},
		scroll: async () => assert.fail("this host cannot see the page's own requests, so nothing scrolls for one"),
		sleep: async () => undefined,
		random: () => 0,
		observesRequests: false,
		every: () => () => undefined,
	};
	const run = async (state) => {
		const outcome = new CollectionOutcome("facebook.", ["posts"]);
		await collectFacebook(
			{
				requested: new Map([["posts", { name: "posts" }]]),
				state,
				emittedAt: "2026-10-26T00:00:00.000Z",
				emit: async (message) => {
					if (message.type === "STATE") outcome.checkpoint(message.stream, message.cursor);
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
			{ posts: 3 },
		);
		return outcome.finalize(new Set(), new Set());
	};
	setTimelinePages(6);
	try {
		const first = await run({});
		assert.equal(first.partial, true);
		assert.equal(first.streams[0].confirmedEmptyInventory, false);
		const place = first.streams[0].checkpoint?.cursor;
		assert.equal(place?.next_cursor, "posts-c4");
		assert.deepEqual(cursors.splice(0), ["posts-c1", "posts-c2", "posts-c3"]);
		assert.equal(ids.size, 20);

		const second = await run({ posts: place });
		assert.equal(second.partial, false);
		assert.deepEqual(second.streams[0].checkpoint?.cursor, {});
		// Two pages at the top show that nothing is new there.
		assert.deepEqual(cursors, ["posts-c1", "posts-c4", "posts-c5"]);
		assert.equal(ids.size, 30);
	} finally {
		setTimelinePages(0);
	}
});
