// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { parseMessageRow, buildMessageAttachmentRecords } from "./parsers.ts";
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

test("an empty attachment slot does not hide later attachment content or change its index", () => {
	// Slack's attachment arrays carry ordered previews. An empty slot must
	// not make a subsequent ordinary preview disappear or take a new key.
	const records = buildMessageAttachmentRecords(parsed({
		attachments: [
			{ fallback: "First preview", text: "Red cups" },
			null,
			{ fallback: "Third preview", text: "Blue plates" },
		],
	}));
	const later = records.find(record => record.index === 2);
	assert.ok(later, "the later valid attachment still arrives");
	assert.equal(later.id, "C0123456789:1790450000.000200:att:2");
	assert.equal(later.text, "Blue plates");
	assert.equal(records[0]?.text, "Red cups");
});
