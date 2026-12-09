// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { collectAnthropicLive } from "./index.ts";
import { at, CAP_ENV, conv, harness, withEnv } from "./test-support.ts";

const CHAT = ["conversations", "messages"];

function conversations() {
	return [conv(1, 10), conv(2, 20), conv(3, 30)];
}

test("declare both chat streams finished only after the final checkpoint", async () => {
	const h = harness(conversations(), { streams: CHAT });
	const checkpoints: string[] = [];
	const { emit, declareFinished } = h.ctx;
	h.ctx.emit = async (message) => {
		await emit(message);
		if (message.type === "STATE") {
			checkpoints.push(message.stream);
		}
	};
	h.ctx.declareFinished = (stream) => {
		assert.equal(checkpoints.length, 8, "all checkpoints have completed");
		assert.equal(h.detailReads().length, 3, "all details were read");
		declareFinished?.(stream);
	};
	await collectAnthropicLive(h.ctx);
	assert.deepEqual(h.finished, CHAT);
	assert.deepEqual(h.skips(), []);
});

test("a backlog run makes no declaration until its resumed walk reaches the end", async () => {
	const convs = conversations();
	const partial = harness(convs, { streams: CHAT });
	await withEnv({ [CAP_ENV]: "1" }, () => collectAnthropicLive(partial.ctx));
	assert.deepEqual(partial.finished, []);
	assert.equal(partial.skips()[0]?.reason, "anthropic_live_backlog_deferred");
	assert.equal(partial.detailReads().length, 1);

	const resumed = harness(convs, { streams: CHAT, state: partial.nextState() });
	await collectAnthropicLive(resumed.ctx);
	assert.deepEqual(resumed.finished, CHAT);
	assert.equal(resumed.detailReads().length, 2);
});

test("an empty walk declares only the requested unbounded chat streams", async () => {
	const empty = harness([], { streams: ["conversations"] });
	await collectAnthropicLive(empty.ctx);
	assert.deepEqual(empty.finished, ["conversations"]);

	for (const scope of [
		{ time_range: { since: at(10) } },
		{ resources: ["fixture-conversation"] },
		{ fields: ["id"] },
	]) {
		const bounded = harness(conversations(), {
			streams: CHAT,
			scopes: { messages: scope },
		});
		await collectAnthropicLive(bounded.ctx);
		assert.deepEqual(bounded.finished, ["conversations"]);
	}
});
