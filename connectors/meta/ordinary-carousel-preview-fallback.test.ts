// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { postRecord } from "./parsers.ts";

test("an empty direct preview does not hide a populated carousel preview", () => {
	// Optional images are represented by image_versions2 / carousel_media
	// in the ordinary timeline fixture shape. No media is fetched.
	const record = postRecord({
		node: {
			id: "fictional-post-1",
			caption: { text: "Invented photograph" },
			image_versions2: { candidates: [{ url: "" }] },
			carousel_media: [{
				image_versions2: { candidates: [{ url: "https://example.invalid/preview.jpg" }] },
			}],
		},
	});
	assert.ok(record);
	assert.equal(record.id, "fictional-post-1");
	assert.equal(record.media_url, "https://example.invalid/preview.jpg");
});
