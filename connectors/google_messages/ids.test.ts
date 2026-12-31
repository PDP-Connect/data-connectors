// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The ids of the records, spelled out: they are stored for ever. */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { MemoryChat } from "./memory-phone.ts";
import { A, ago, B, msg, Run } from "./test-support.ts";

test("a change here would store everything of everybody twice", async () => {
	const chats: MemoryChat[] = [
		{
			address: A,
			messages: [
				msg("1", ago(3), { text: "a", files: ["one"] }),
				msg("2", ago(3), { text: "b" }),
			],
		},
		{ group: { id: "g", members: [A, B] }, messages: [msg("3", ago(2))] },
	];
	const run = new Run(chats);
	await run.sync();
	const ids = (stream: string) =>
		run
			.stored(stream)
			.map((one) => one.id)
			.sort();
	// One by address, one by its members.
	assert.deepEqual(ids("conversations"), [
		"c_832d13091ee9f73fc4e954aa",
		"c_c0da41817f0cacf24529b95b",
	]);
	// A message, its twin of one millisecond, and the group's.
	assert.deepEqual(ids("messages"), [
		"m_1780012800000_a95929bae0e0",
		"m_1780012800000_a95929bae0e0_2",
		"m_1780099200000_e8fb20406666",
	]);
	assert.deepEqual(ids("attachments"), ["m_1780012800000_a95929bae0e0_1"]);
});
