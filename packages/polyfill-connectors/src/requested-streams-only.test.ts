// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { forRequestedStreams } from "./requested-streams-only.ts";

const ASKED = new Set(["messages"]);
const COUNTS = { type: "DETAIL_COVERAGE", stream: "messages" };

for (const message of [
	{ type: "STATE", stream: "messages", cursor: {} },
	{ type: "PROGRESS", stream: "messages", message: "Reading" },
	{ type: "PROGRESS", message: "Reading" },
	{ type: "SKIP_RESULT", reason: "x" },
	{ ...COUNTS, state_stream: "messages" },
	{ type: "DONE", status: "succeeded" },
])
	test(`${message.type} about ${"stream" in message ? message.stream : "no stream"} goes out as it is`, () => {
		assert.equal(forRequestedStreams(message, ASKED), message);
	});

for (const message of [
	{ type: "STATE", stream: "chats", cursor: {} },
	{ type: "SKIP_RESULT", stream: "chats", reason: "x" },
	{ type: "DETAIL_GAP", stream: "chats" },
	{ ...COUNTS, stream: "chats", state_stream: "chats" },
	{ ...COUNTS, state_stream: "chats" },
])
	test(`${message.type} about a stream that was not asked for stays inside: ${message.stream}`, () => {
		assert.equal(forRequestedStreams(message, ASKED), null);
	});

test("a progress line about a stream that was not asked for goes out without the name", () => {
	const line = {
		type: "PROGRESS",
		stream: "chats",
		message: "Reading",
		count: 2,
	};
	assert.deepEqual(forRequestedStreams(line, ASKED), {
		type: "PROGRESS",
		message: "Reading",
		count: 2,
	});
	assert.equal(
		line.stream,
		"chats",
		"the connector's own message is unchanged",
	);
});
