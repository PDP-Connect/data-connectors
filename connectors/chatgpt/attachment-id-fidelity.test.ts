// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { extractMessage, toMessageRecord } from "./parsers.ts";
import { validateRecord } from "./schemas.ts";

test("message keeps every supplied attachment ID in provider order", () => {
	const record = extractMessage(
		"note",
		{
			message: {
				author: { role: "user" },
				content: { content_type: "text", parts: ["Two invented files"] },
				metadata: {
					attachments: [
						{ id: "fixture-file-2" },
						{},
						{ id: "fixture-file-1" },
						{ id: "" },
					],
				},
			},
		},
		"fictional-chat",
		true,
	);
	assert.ok(record);
	const wire = toMessageRecord(record, "fictional-chat");
	assert.equal(validateRecord("messages", wire).ok, true);
	assert.equal(wire.content, "Two invented files");
	assert.deepEqual(wire.attachment_ids, ["fixture-file-2", "fixture-file-1"]);
});
