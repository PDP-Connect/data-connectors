// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { parseMessageRow, buildReactionRecords } from "./parsers.ts";
import type { MessageRow } from "./types.ts";

function parsed(data: unknown) {
	const row: MessageRow = {
		CHANNEL_ID: "C0123456789",
		TS: "1790450000.000200",
		THREAD_TS: null,
		IS_PARENT: 0,
		TXT: "Fictional example",
		NUM_FILES: null,
		DATA: JSON.stringify(data),
	};
	return parseMessageRow(row, "2026-09-28T00:00:00.000Z");
}

test("an unreadable reaction between valid ones does not lose the later reaction", () => {
	// Same name/users/count vocabulary as message-with-reactions.json,
	// but the middle entry has no name so it cannot identify a reaction.
	const records = buildReactionRecords(parsed({
		reactions: [
			{ name: "eyes", users: ["U0111111111"], count: 1 },
			{ users: ["U0222222222"], count: 1 },
			{ name: "tada", users: ["U0333333333"], count: 1 },
		],
	}));
	assert.deepEqual(records.map(r => r.id), [
		"C0123456789:1790450000.000200:eyes:U0111111111",
		"C0123456789:1790450000.000200:tada:U0333333333",
	]);
});
