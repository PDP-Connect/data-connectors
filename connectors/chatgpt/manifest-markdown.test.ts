// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("the shipped ChatGPT message body declares markdown, including its blob projection", () => {
	const manifest = JSON.parse(
		readFileSync(new URL("./manifest.json", import.meta.url), "utf8"),
	);
	const messages = manifest.streams.find(
		(stream: { name: string }) => stream.name === "messages",
	);
	assert.ok(messages, "the messages stream is shipped");
	const { content, blob_ref: blobRef } = messages.schema.properties;
	assert.deepEqual(content.type, ["string", "null"]);
	assert.equal(content.contentMediaType, "text/markdown");
	assert.equal(blobRef.x_pdpp_blob_projects_field, "content");
});
