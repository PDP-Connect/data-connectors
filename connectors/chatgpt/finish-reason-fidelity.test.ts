// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { extractMessage, toMessageRecord } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

test("message finish reason distinguishes an intermediate step from a finished reply", () => {
	for (const [endTurn, expected] of [
		[false, "tool_calls"],
		[true, "stop"],
	] as const) {
		const record = extractMessage(
			"reply",
			{
				message: {
					author: { role: "assistant" },
					content: { content_type: "text", parts: ["Invented reply"] },
					end_turn: endTurn,
					metadata: { finish_details: { type: "stop" } },
				},
			},
			"fictional-chat",
			true,
		);
		assert.ok(record);
		const wire = toMessageRecord(record, "fictional-chat");
		assert.equal(validateRecord("messages", wire).ok, true);
		assert.equal(wire.finish_reason, expected);
	}
});
