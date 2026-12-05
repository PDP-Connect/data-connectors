// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { addDays, normaliseRetry, readCursor } from "./index.ts";

test("preserves all 500 separate unreadable days when saving and loading a cursor", () => {
	const floor = "2022-01-01";
	const unread = Array.from({ length: 500 }, (_, index) => {
		const day = addDays(floor, index * 2);
		return { from: day, to: day };
	});
	const saved = normaliseRetry(unread);
	const json = JSON.stringify({
		floor,
		next_day: addDays(floor, 1000),
		retry: saved.retry,
		retry_next: unread[0]?.from,
	});
	const reloaded = readCursor(JSON.parse(json));
	assert.equal(saved.dropped, 0);
	assert.deepEqual(reloaded.retry, unread);
	assert.equal(reloaded.retry_next, floor);
});
