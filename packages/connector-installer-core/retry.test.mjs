// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchWithRetry } from "./retry.mjs";

test("non-finite or unsafe retry counts cannot extend the fetch loop", async () => {
	for (const attempts of [
		Infinity,
		"Infinity",
		-Infinity,
		NaN,
		Number.MAX_SAFE_INTEGER + 1,
	]) {
		let calls = 0;
		const response = await fetchWithRetry("https://fixture.invalid/asset", {
			attempts,
			sleep: async () => {},
			onRetry: async () => {},
			fetchImpl: async () =>
				new Response(null, { status: ++calls === 1 ? 503 : 200 }),
		});
		assert.equal(response.status, 503);
		assert.equal(calls, 1);
	}
});

test("ordinary finite retry counts still use the floored budget", async () => {
	let calls = 0;
	const response = await fetchWithRetry("https://fixture.invalid/asset", {
		attempts: 2.9,
		sleep: async () => {},
		onRetry: async () => {},
		fetchImpl: async () =>
			new Response(null, { status: ++calls === 1 ? 503 : 200 }),
	});
	assert.equal(response.status, 200);
	assert.equal(calls, 2);
});
