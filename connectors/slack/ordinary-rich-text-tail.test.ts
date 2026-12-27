// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { parseMessageRow, buildMessageRecord } from "./parsers.ts";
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

test("an empty inline rich-text child does not lose the rest of its section", () => {
	// The rich-text section follows the message-display-text.json shape,
	// with an innocuous empty inline span between two ordinary text spans.
	const record = buildMessageRecord(parsed({
		blocks: [{
			type: "rich_text",
			elements: [{
				type: "rich_text_section",
				elements: [
					{ type: "text", text: "Red" },
					{ type: "text", text: "" },
					{ type: "text", text: " and blue" },
				],
			}],
		}],
	}));
	assert.equal(record.display_text, "Red and blue");
	assert.equal(record.text, "Fictional example");
});
