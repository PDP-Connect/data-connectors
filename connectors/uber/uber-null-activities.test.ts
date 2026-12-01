// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchAllActivities } from "./index.ts";

test("refuses a null trip list but accepts a genuinely empty history", async () => {
	const read = (activities: unknown) => fetchAllActivities(
		async () => ({ status: 200, body: JSON.stringify({ data: { activities: { past: { activities } } } }) }),
		async () => {},
	);
	await assert.rejects(read(null), /Malformed Activities data/);
	assert.deepEqual(await read([]), { activities: [], truncated: false, incomplete: false });
});
