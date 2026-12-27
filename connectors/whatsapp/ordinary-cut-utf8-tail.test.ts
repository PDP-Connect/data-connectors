// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
	streamWhatsAppChatLinesFromBytes,
	streamWhatsAppChatMessagesAsync,
} from "./parsers.ts";

test("a cut-off export's unfinished final UTF-8 character is represented instead of silently lost", async () => {
	// A local copy of a fictional export stopped partway through writing an
	// emoji. The already present bytes should be represented just as the
	// ordinary whole-buffer UTF-8 decoder represents them, not discarded.
	const body = Buffer.concat([
		Buffer.from("[1/14/24, 9:15:22 AM] Fictional A: last ", "utf8"),
		Buffer.from([0xf0, 0x9f]),
	]);
	const contents: string[] = [];
	await streamWhatsAppChatMessagesAsync(
		streamWhatsAppChatLinesFromBytes(body),
		"0123456789abcdef", "month_first",
		step => { if (step.kind === "message") contents.push(step.message.content); },
	);
	assert.deepEqual(contents, ["last \ufffd"]);
});
