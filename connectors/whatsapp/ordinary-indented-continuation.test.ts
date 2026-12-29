// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
	streamWhatsAppChatLinesFromBytes,
	streamWhatsAppChatMessagesAsync,
} from "./parsers.ts";

test("continuation lines preserve the spacing of a multi-line ordinary message", async () => {
	const body = [
		"[1/14/24, 9:15:22 AM] Fictional A: A little drawing",
		"  red",
		"    orange  ",
		"  yellow",
		"[1/14/24, 9:16:00 AM] Fictional B: Nice colors",
	].join("\r\n");
	const contents: string[] = [];
	await streamWhatsAppChatMessagesAsync(
		streamWhatsAppChatLinesFromBytes(Buffer.from(body, "utf8")),
		"0123456789abcdef", "month_first",
		step => { if (step.kind === "message") contents.push(step.message.content); },
	);
	assert.deepEqual(contents, [
		"A little drawing\n  red\n    orange  \n  yellow",
		"Nice colors",
	]);
});
