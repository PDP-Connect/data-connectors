// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { REDDIT_RETRYABLE_PATTERN } from "./index.ts";

test("classifies the leading Reddit HTTP status independently of later path text", () => {
	assert.equal(
		REDDIT_RETRYABLE_PATTERN.test(
			"reddit_http_404 [endpoint /user/reddit_http_503/saved]",
		),
		false,
	);
	assert.equal(
		REDDIT_RETRYABLE_PATTERN.test(
			"reddit_http_503 [endpoint /user/member/saved]",
		),
		true,
	);
	assert.equal(
		REDDIT_RETRYABLE_PATTERN.test(
			"reddit_http_0 [endpoint /user/member/saved]",
		),
		true,
	);
});
