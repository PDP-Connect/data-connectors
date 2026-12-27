// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { extractMessage, toMessageRecord } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

test("message keeps both source citations and their spans on the wire", () => {
	const citations = [
		{
			start_ix: 0,
			end_ix: 5,
			metadata: {
				title: "First reference",
				url: "https://example.invalid/one",
			},
		},
		{
			start_ix: 6,
			end_ix: 10,
			metadata: {
				title: "Second reference",
				url: "https://example.invalid/two",
			},
		},
	];
	const record = extractMessage(
		"reply",
		{
			message: {
				author: { role: "assistant" },
				content: { content_type: "text", parts: ["Alpha beta"] },
				metadata: { citations },
			},
		},
		"fictional-chat",
		true,
	);
	assert.ok(record);
	const wire = toMessageRecord(record, "fictional-chat");
	assert.equal(validateRecord("messages", wire).ok, true);
	assert.equal(wire.content, "Alpha beta");
	assert.deepEqual(wire.citations, citations);
});
