// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { youtubePageShimAdapter } from "./pageshim.ts";

// Synthetic facade: the page value changes after the wait is satisfied, the
// way a transient readiness flag does.
function facadeWithChangingValue() {
	let reads = 0;
	return {
		goto: async () => null,
		evaluate: async () => {
			reads += 1;
			return reads === 1 ? "while-satisfied" : "after-it-changed";
		},
		waitForFunction: async () => ({ dispose: async () => undefined }),
	};
}

test("waitForFunction hands back the value read when the wait succeeded, not a later one", async () => {
	const page = youtubePageShimAdapter(facadeWithChangingValue() as never);
	const handle = await page.waitForFunction((() => "x") as never, undefined);
	assert.equal(await handle.jsonValue(), "while-satisfied");
	assert.equal(await handle.jsonValue(), "while-satisfied");
});

test("waitForFunction still returns a handle when the one capture read fails", async () => {
	let reads = 0;
	const page = youtubePageShimAdapter({
		goto: async () => null,
		evaluate: async () => {
			reads += 1;
			if (reads === 1) throw new Error("inert capture failure");
			return "read-later";
		},
		waitForFunction: async () => ({ dispose: async () => undefined }),
	} as never);
	const handle = await page.waitForFunction((() => "x") as never, undefined);
	assert.equal(await handle.jsonValue(), "read-later");
});
