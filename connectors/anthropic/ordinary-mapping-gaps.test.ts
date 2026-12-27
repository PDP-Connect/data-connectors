// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
	parseConversation,
	parseMessage,
	parseProjectDocument,
} from "./parsers.ts";

test("a named conversation keeps its actual title, not its summary", () => {
	const parsed = parseConversation({
		uuid: "fixture-chat",
		name: "Garden notebook",
		summary: "Planning spring seedlings",
		chat_messages: [],
	});
	assert.equal(parsed?.conversation.title, "Garden notebook");
});

test("content blocks retain the indentation and trailing newline of the source", () => {
	const record = parseMessage(
		{
			uuid: "fixture-message",
			content: [
				{ type: "text", text: "    first line" },
				{ type: "text", text: "    second line\n" },
			],
		},
		"fixture-chat",
	);
	assert.equal(record?.content, "    first line\n    second line\n");
});

test("an edited project document retains its own distinct modification date", () => {
	const doc = parseProjectDocument(
		{
			uuid: "fixture-document",
			filename: "garden.md",
			content: "Seeds and planting dates",
			created_at: "2026-01-03T10:00:00.000Z",
			updated_at: "2026-02-17T16:30:00.000Z",
		},
		"fixture-project",
	);
	assert.equal(doc?.create_time, "2026-01-03T10:00:00.000Z");
	assert.equal(doc?.update_time, "2026-02-17T16:30:00.000Z");
});
