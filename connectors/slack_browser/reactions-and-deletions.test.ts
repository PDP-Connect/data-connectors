// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { collectSlackBrowser } from "./collector.ts";
import { CONNECTOR_CONFIG } from "./index.ts";
import {
	DEFAULT_OPTIONS,
	FIXTURE_NOW,
	fakeApi,
	harness,
	TEAM,
} from "./test-support.ts";
import { SlackApiError } from "./web-api.ts";

const TS = "1790500000.000100";
const ALL = ["U0000000001", "U0000000002", "U0000000003"];

/** One conversation, one message three people reacted to, one of them listed. */
async function readPopularMessage(
	fullList: unknown,
	streams = ["messages", "reactions"],
) {
	const h = harness(streams);
	const api = fakeApi(({ method }) => {
		if (method === "users.conversations") {
			return { channels: [{ id: "C0000000001", name: "general" }], ok: true };
		}
		if (method === "conversations.history") {
			return {
				has_more: false,
				messages: [
					{
						reactions: [{ count: 3, name: "wave", users: ALL.slice(0, 1) }],
						text: "hello",
						ts: TS,
						type: "message",
						user: ALL[0],
					},
				],
				ok: true,
			};
		}
		return method === "reactions.get" ? fullList : undefined;
	});
	await collectSlackBrowser(
		h.ctx,
		{ api, concurrency: 1, now: () => FIXTURE_NOW },
		[TEAM],
		DEFAULT_OPTIONS,
	);
	return { asked: api.calls.filter((c) => c.method === "reactions.get"), h };
}

test("a reaction Slack shortened is stored with everyone who gave it", async () => {
	const { asked, h } = await readPopularMessage({
		message: { reactions: [{ count: 3, name: "wave", users: ALL }], ts: TS },
		ok: true,
		type: "message",
	});
	assert.deepEqual(
		asked.map((c) => c.params),
		[{ channel: "C0000000001", full: "true", timestamp: TS }],
	);
	assert.deepEqual(
		h.of("reactions").map((r) => r.user_id),
		ALL,
	);
	const coverage = h.coverage().find((c) => c.stream === "reactions");
	assert.equal(coverage?.considered, 1);
	assert.equal(coverage?.covered, 1);
});

test("an empty detail answer does not erase the people named by history", async () => {
	const { h } = await readPopularMessage({
		message: { reactions: [], ts: TS },
		ok: true,
		type: "message",
	});
	assert.deepEqual(h.of("reactions").map((r) => r.user_id), ALL.slice(0, 1));
	assert.equal(h.coverage().find((c) => c.stream === "reactions")?.covered, 0);
});

test("a message whose people Slack will not name in full is not counted as covered", async () => {
	const { h } = await readPopularMessage({
		error: "message_not_found",
		ok: false,
	});
	assert.equal(h.of("messages").length, 1);
	assert.deepEqual(
		h.of("reactions").map((r) => r.user_id),
		ALL.slice(0, 1),
	);
	const coverage = h.coverage().find((c) => c.stream === "reactions");
	assert.equal(coverage?.considered, 1);
	assert.equal(coverage?.covered, 0);
	assert.equal(h.gaps().length, 0);
});

test("when Slack does not answer for the full list, the conversation is read again next time", async () => {
	const { h } = await readPopularMessage(
		new SlackApiError("reactions.get", "ratelimited", true, null),
	);
	assert.deepEqual(
		h.gaps().map((g) => g.record_key),
		["C0000000001"],
	);
	assert.deepEqual(h.state("messages")?.channel_last_ts, {});
});

test("the full list is not asked for when reactions are not collected", async () => {
	const { asked } = await readPopularMessage(undefined, ["messages"]);
	assert.equal(asked.length, 0);
});

test("a message Slack reports as deleted is deleted, and nothing else is", () => {
	const { isTombstone } = CONNECTOR_CONFIG as {
		isTombstone?: (stream: string, data: Record<string, unknown>) => boolean;
	};
	assert.equal(
		isTombstone?.("messages", { id: "C1:1", is_tombstone: true }),
		true,
	);
	assert.equal(
		isTombstone?.("messages", { id: "C1:1", is_tombstone: false }),
		false,
	);
	assert.equal(
		isTombstone?.("reactions", { id: "C1:1", is_tombstone: true }),
		false,
	);
});
